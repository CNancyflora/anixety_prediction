import type { Assessment, InterviewSession, PracticeSession, UserProfile, ResumeReport } from '@/types';
import { db } from './firebase';
import {
  doc, setDoc, getDoc, collection,
  getDocs, serverTimestamp, onSnapshot, Unsubscribe
} from 'firebase/firestore';

// ── User-scoped key generators ────────────────────────────
// Every key is namespaced by uid so different users NEVER share cache entries.
const LS = {
  PROFILE:     (uid: string) => `ch_profile_${uid}`,
  ASSESSMENTS: (uid: string) => `ch_assessments_${uid}`,
  INTERVIEWS:  (uid: string) => `ch_interviews_${uid}`,
  PRACTICES:   (uid: string) => `ch_practices_${uid}`,
  RESUMES:     (uid: string) => `ch_resumes_${uid}`,
};

// ── Helpers ───────────────────────────────────────────────
function ls_get<T>(key: string): T[] {
  if (typeof window === 'undefined') return [];
  try { return JSON.parse(localStorage.getItem(key) || '[]'); } catch { return []; }
}
function ls_set(key: string, val: unknown) {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}
function ls_push<T extends { id: string }>(key: string, item: T) {
  const arr = ls_get<T>(key);
  const updated = [item, ...arr.filter(a => a.id !== item.id)];
  ls_set(key, updated);
}

export function parseTimestamp(val: any): number {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (val.toMillis && typeof val.toMillis === 'function') return val.toMillis();
  if (val.toDate && typeof val.toDate === 'function') return val.toDate().getTime();
  const d = new Date(val);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

// ── Clear cache ───────────────────────────────────────────
/**
 * Wipes every key that starts with "ch_" from localStorage.
 * Call this on logout so no stale data lingers for the next user.
 */
export function clearAllCache() {
  if (typeof window === 'undefined') return;
  const keysToRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('ch_')) keysToRemove.push(key);
  }
  keysToRemove.forEach(k => localStorage.removeItem(k));
  ['calmhire_history', 'calmhire_last_report', 'interview_history',
   'history', 'user_data', 'session_data'].forEach(k => localStorage.removeItem(k));
}

// ── User Profile ──────────────────────────────────────────
export async function saveProfile(uid: string, profile: UserProfile) {
  ls_set(LS.PROFILE(uid), profile);
  try {
    await setDoc(doc(db, 'users', uid), { ...profile, updatedAt: serverTimestamp() }, { merge: true });
  } catch (e) {
    console.warn('Firestore profile save failed', e);
  }
}

export async function loadProfile(uid: string): Promise<UserProfile | null> {
  // Always query Firestore first so changes from mobile are immediately fetched
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (snap.exists()) {
      const data = snap.data() as UserProfile;
      ls_set(LS.PROFILE(uid), data);
      return data;
    }
  } catch (e) {
    console.warn('Firestore profile load failed, falling back to cache', e);
  }

  // Fallback to local cache only if offline or network error
  const cached = typeof window !== 'undefined' ? localStorage.getItem(LS.PROFILE(uid)) : null;
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as UserProfile;
      if (parsed.uid === uid) return parsed;
    } catch {}
  }
  return null;
}

/**
 * Real-time subscription to user profile changes (e.g. mobile edits)
 */
export function subscribeProfile(uid: string, callback: (profile: UserProfile | null) => void): Unsubscribe {
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      if (snap.exists()) {
        const data = snap.data() as UserProfile;
        ls_set(LS.PROFILE(uid), data);
        callback(data);
      } else {
        callback(null);
      }
    },
    (err) => {
      console.warn('Profile subscription error', err);
      // Fallback to cached profile
      const cached = typeof window !== 'undefined' ? localStorage.getItem(LS.PROFILE(uid)) : null;
      if (cached) {
        try { callback(JSON.parse(cached)); } catch {}
      }
    }
  );
}

// ── Assessments ───────────────────────────────────────────
export async function saveAssessment(uid: string, assessment: Assessment) {
  ls_push(LS.ASSESSMENTS(uid), assessment);
  try {
    await setDoc(
      doc(db, 'users', uid, 'assessments', assessment.id),
      {
        ...assessment,
        userId: uid,
        createdAt: serverTimestamp(),
        completedAt: assessment.completedAt || new Date().toISOString()
      },
      { merge: true }
    );
  } catch (e) {
    console.warn('Firestore assessment save failed', e);
  }
}

function mapAssessmentDoc(d: any, uid: string): Assessment {
  const data = d.data();
  return {
    id: data.id || d.id,
    userId: data.userId || uid,
    completedAt: data.completedAt?.toDate ? data.completedAt.toDate().toISOString() : (data.completedAt || (data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString())),
    responses: data.responses || [],
    scores: data.scores || {},
    recommendations: data.recommendations || []
  } as Assessment;
}

export async function fetchAssessments(uid: string): Promise<Assessment[]> {
  try {
    const snap = await getDocs(collection(db, 'users', uid, 'assessments'));
    if (!snap.empty) {
      const list = snap.docs.map(d => mapAssessmentDoc(d, uid));
      // Safe in-memory sorting by completedAt or createdAt desc
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.ASSESSMENTS(uid), list);
      return list;
    }
  } catch (e) {
    console.warn('Firestore assessment fetch failed', e);
  }
  return ls_get<Assessment>(LS.ASSESSMENTS(uid));
}

/**
 * Real-time subscription to assessments (updates when mobile completes an assessment)
 */
export function subscribeAssessments(uid: string, callback: (assessments: Assessment[]) => void): Unsubscribe {
  return onSnapshot(
    collection(db, 'users', uid, 'assessments'),
    (snap) => {
      const list = snap.docs.map(d => mapAssessmentDoc(d, uid));
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.ASSESSMENTS(uid), list);
      callback(list);
    },
    (err) => {
      console.warn('Assessments subscription error', err);
      callback(ls_get<Assessment>(LS.ASSESSMENTS(uid)));
    }
  );
}

export function getAssessments(uid: string): Assessment[] {
  return ls_get<Assessment>(LS.ASSESSMENTS(uid));
}

export async function fetchLatestAssessment(uid: string): Promise<Assessment | null> {
  const list = await fetchAssessments(uid);
  return list.length > 0 ? list[0] : null;
}

export function getLatestAssessment(uid: string): Assessment | null {
  const list = getAssessments(uid);
  return list.length > 0 ? list[0] : null;
}

// ── Interview Sessions ────────────────────────────────────
export async function saveInterview(uid: string, session: InterviewSession) {
  ls_push(LS.INTERVIEWS(uid), session);
  try {
    await setDoc(
      doc(db, 'users', uid, 'interviews', session.id),
      {
        ...session,
        userId: uid,
        createdAt: serverTimestamp(),
        completedAt: session.completedAt || new Date().toISOString()
      },
      { merge: true }
    );
  } catch (e) {
    console.warn('Firestore interview save failed', e);
  }
}

function mapInterviewDoc(d: any, uid: string): InterviewSession {
  const data = d.data();
  const overallScore = data.overallScore !== undefined ? data.overallScore : (data.score !== undefined ? data.score : null);
  return {
    id: data.id || d.id,
    userId: data.userId || uid,
    type: data.type || 'General',
    difficulty: data.difficulty || 'intermediate',
    startedAt: data.startedAt?.toDate ? data.startedAt.toDate().toISOString() : (data.startedAt || new Date().toISOString()),
    completedAt: data.completedAt?.toDate ? data.completedAt.toDate().toISOString() : (data.completedAt || (data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString())),
    targetRole: data.targetRole || data.role || 'General',
    questions: data.questions || [],
    responses: data.responses || [],
    overallScore,
    componentScores: data.componentScores || {
      communication: overallScore,
      speakingConfidence: overallScore,
      answerStructure: overallScore,
      voiceClarity: overallScore,
      responseTime: 5
    },
    feedback: data.feedback || [],
    strengths: data.strengths || [],
    improvements: data.improvements || []
  } as InterviewSession;
}

export async function fetchInterviews(uid: string): Promise<InterviewSession[]> {
  try {
    const snap = await getDocs(collection(db, 'users', uid, 'interviews'));
    if (!snap.empty) {
      const list = snap.docs.map(d => mapInterviewDoc(d, uid));
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.INTERVIEWS(uid), list);
      return list;
    }
  } catch (e) {
    console.warn('Firestore interview fetch failed', e);
  }
  return ls_get<InterviewSession>(LS.INTERVIEWS(uid));
}

/**
 * Real-time subscription to interviews (updates when mobile completes an interview)
 */
export function subscribeInterviews(uid: string, callback: (interviews: InterviewSession[]) => void): Unsubscribe {
  return onSnapshot(
    collection(db, 'users', uid, 'interviews'),
    (snap) => {
      const list = snap.docs.map(d => mapInterviewDoc(d, uid));
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.INTERVIEWS(uid), list);
      callback(list);
    },
    (err) => {
      console.warn('Interviews subscription error', err);
      callback(ls_get<InterviewSession>(LS.INTERVIEWS(uid)));
    }
  );
}

export function getInterviews(uid: string): InterviewSession[] {
  return ls_get<InterviewSession>(LS.INTERVIEWS(uid));
}

export function getInterview(uid: string, id: string): InterviewSession | null {
  return getInterviews(uid).find(s => s.id === id) ?? null;
}

// ── Practice Sessions ─────────────────────────────────────
export async function savePractice(uid: string, session: PracticeSession) {
  ls_push(LS.PRACTICES(uid), session);
  try {
    await setDoc(
      doc(db, 'users', uid, 'practices', session.id),
      {
        ...session,
        userId: uid,
        createdAt: serverTimestamp(),
        completedAt: session.completedAt || new Date().toISOString()
      },
      { merge: true }
    );
  } catch (e) {
    console.warn('Firestore practice save failed', e);
  }
}

function mapPracticeDoc(d: any, uid: string): PracticeSession {
  const data = d.data();
  return {
    id: data.id || d.id,
    userId: data.userId || uid,
    type: data.type || 'speaking',
    questionId: data.questionId || 'q1',
    questionText: data.questionText || '',
    completedAt: data.completedAt?.toDate ? data.completedAt.toDate().toISOString() : (data.completedAt || (data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString())),
    duration: data.duration || 0,
    metrics: data.metrics || {},
    speakingConfidenceIndicator: data.speakingConfidenceIndicator ?? null
  } as PracticeSession;
}

export async function fetchPractices(uid: string): Promise<PracticeSession[]> {
  try {
    const snap = await getDocs(collection(db, 'users', uid, 'practices'));
    if (!snap.empty) {
      const list = snap.docs.map(d => mapPracticeDoc(d, uid));
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.PRACTICES(uid), list);
      return list;
    }
  } catch (e) {
    console.warn('Firestore practice fetch failed', e);
  }
  return ls_get<PracticeSession>(LS.PRACTICES(uid));
}

/**
 * Real-time subscription to practices (updates when mobile completes practice sessions)
 */
export function subscribePractices(uid: string, callback: (practices: PracticeSession[]) => void): Unsubscribe {
  return onSnapshot(
    collection(db, 'users', uid, 'practices'),
    (snap) => {
      const list = snap.docs.map(d => mapPracticeDoc(d, uid));
      list.sort((a, b) => parseTimestamp(b.completedAt) - parseTimestamp(a.completedAt));
      ls_set(LS.PRACTICES(uid), list);
      callback(list);
    },
    (err) => {
      console.warn('Practices subscription error', err);
      callback(ls_get<PracticeSession>(LS.PRACTICES(uid)));
    }
  );
}

export function getPractices(uid: string): PracticeSession[] {
  return ls_get<PracticeSession>(LS.PRACTICES(uid));
}

// ── ID generator ──────────────────────────────────────────
export function newId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── Resume Reports ────────────────────────────────────────
export async function saveResumeReport(uid: string, report: ResumeReport) {
  ls_push(LS.RESUMES(uid), report);
  try {
    await setDoc(
      doc(db, 'users', uid, 'resumes', report.id),
      { ...report, createdAt: serverTimestamp() }
    );
  } catch (e) {
    console.warn('Firestore resume save failed', e);
  }
}

export function getResumeReports(uid: string): ResumeReport[] {
  return ls_get<ResumeReport>(LS.RESUMES(uid));
}

export function getResumeReport(uid: string, id: string): ResumeReport | null {
  return getResumeReports(uid).find(r => r.id === id) ?? null;
}

export function deleteResumeReport(uid: string, id: string) {
  const arr = getResumeReports(uid);
  const updated = arr.filter(r => r.id !== id);
  ls_set(LS.RESUMES(uid), updated);
}

// ── Dashboard summary ─────────────────────────────────────
export function getDashboardData(uid: string) {
  const latestAssessment = getLatestAssessment(uid);
  const interviews = getInterviews(uid);
  const practices = getPractices(uid);

  return {
    latestAssessment,
    totalInterviews: interviews.length,
    totalPractices: practices.length,
    latestInterview: interviews[0] ?? null,
  };
}
