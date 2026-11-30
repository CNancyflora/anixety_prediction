import { NextRequest, NextResponse } from "next/server";
import mammoth from "mammoth";

// ── Max file size ─────────────────────────────────────────
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

// ── Role keyword dictionaries ─────────────────────────────
const ROLE_KEYWORDS: Record<string, string[]> = {
  "Software Developer":     ["java", "python", "c++", "git", "sql", "api", "oop", "react", "node", "agile", "aws", "docker", "rest", "linux"],
  "Frontend Developer":     ["html", "css", "javascript", "react", "vue", "angular", "typescript", "webpack", "responsive", "ui", "ux", "sass", "tailwind"],
  "Backend Developer":      ["node", "python", "java", "spring", "django", "express", "sql", "rest", "api", "microservices", "docker", "postgresql", "redis"],
  "Full Stack Developer":   ["react", "node", "javascript", "typescript", "html", "css", "sql", "mongodb", "git", "rest", "api", "docker", "express"],
  "Web Developer":          ["html", "css", "javascript", "react", "node", "typescript", "git", "responsive", "ui", "api", "webpack", "php"],
  "Data Scientist":         ["python", "sql", "pandas", "numpy", "scikit", "machine learning", "statistics", "tableau", "power bi", "deep learning", "r", "tensorflow"],
  "Data Analyst":           ["sql", "excel", "python", "tableau", "power bi", "pandas", "statistics", "data visualization", "reporting", "dashboard", "etl"],
  "Machine Learning Engineer": ["python", "tensorflow", "pytorch", "scikit", "nlp", "deep learning", "neural network", "cv", "model", "training", "deployment"],
  "DevOps Engineer":        ["docker", "kubernetes", "jenkins", "ci/cd", "aws", "azure", "terraform", "ansible", "linux", "git", "bash", "monitoring"],
  "Cloud Engineer":         ["aws", "azure", "gcp", "terraform", "kubernetes", "docker", "iam", "vpc", "s3", "lambda", "cloudformation", "devops"],
  "Android Developer":      ["kotlin", "java", "android", "gradle", "jetpack", "retrofit", "room", "mvvm", "xml", "google play", "firebase", "api"],
  "iOS Developer":          ["swift", "objective-c", "xcode", "cocoapods", "uikit", "swiftui", "rest", "api", "json", "firebase", "mvvm", "app store"],
  "UI/UX Designer":         ["figma", "sketch", "adobe xd", "wireframe", "prototype", "user research", "usability", "design system", "responsive", "accessibility"],
  "Product Manager":        ["roadmap", "agile", "scrum", "product", "stakeholder", "kpi", "user stories", "backlog", "jira", "metrics", "launch"],
  "Cybersecurity":          ["security", "firewall", "penetration testing", "vulnerability", "encryption", "siem", "compliance", "network", "threat", "incident"],
  "Business Analyst":       ["requirements", "stakeholder", "analysis", "documentation", "jira", "sql", "excel", "process", "workflow", "agile", "reporting"],
  "General":                ["communication", "leadership", "teamwork", "problem solving", "analytical", "management", "microsoft office", "excel", "presentation"],
};

function findKeywordDict(targetRole: string): string[] {
  const lower = targetRole.toLowerCase();
  for (const role in ROLE_KEYWORDS) {
    if (lower.includes(role.toLowerCase()) || role.toLowerCase().includes(lower)) {
      return ROLE_KEYWORDS[role];
    }
  }
  // Fuzzy fallback: match by major keyword in role title
  if (/front.?end/i.test(lower)) return ROLE_KEYWORDS["Frontend Developer"];
  if (/back.?end/i.test(lower)) return ROLE_KEYWORDS["Backend Developer"];
  if (/full.?stack/i.test(lower)) return ROLE_KEYWORDS["Full Stack Developer"];
  if (/data\s+scien/i.test(lower)) return ROLE_KEYWORDS["Data Scientist"];
  if (/data\s+analy/i.test(lower)) return ROLE_KEYWORDS["Data Analyst"];
  if (/machine\s+learn|ml\s+eng/i.test(lower)) return ROLE_KEYWORDS["Machine Learning Engineer"];
  if (/devops/i.test(lower)) return ROLE_KEYWORDS["DevOps Engineer"];
  if (/android/i.test(lower)) return ROLE_KEYWORDS["Android Developer"];
  if (/ios|swift/i.test(lower)) return ROLE_KEYWORDS["iOS Developer"];
  if (/cloud/i.test(lower)) return ROLE_KEYWORDS["Cloud Engineer"];
  if (/security|cyber/i.test(lower)) return ROLE_KEYWORDS["Cybersecurity"];
  if (/ui|ux|design/i.test(lower)) return ROLE_KEYWORDS["UI/UX Designer"];
  if (/product\s+man/i.test(lower)) return ROLE_KEYWORDS["Product Manager"];
  if (/business\s+analy/i.test(lower)) return ROLE_KEYWORDS["Business Analyst"];
  // Default fallback
  return ROLE_KEYWORDS["Software Developer"];
}

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const targetRole = (formData.get("targetRole") as string) || "Software Developer";
    const jobDescription = (formData.get("jobDescription") as string) || "";

    if (!file) {
      return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
    }

    // ── File size check ───────────────────────────────────
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json(
        { error: `File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Maximum allowed size is 10 MB.` },
        { status: 400 }
      );
    }

    if (file.size === 0) {
      return NextResponse.json({ error: "The uploaded file is empty." }, { status: 400 });
    }

    // ── Text extraction ───────────────────────────────────
    const fileName = file.name.toLowerCase();
    let text = "";

    try {
      const buffer = Buffer.from(await file.arrayBuffer());

      if (fileName.endsWith(".pdf") || file.type === "application/pdf") {
        // Use pdf-parse's core parser directly to avoid index.js debug test file load
        const pdfParse = require("pdf-parse/lib/pdf-parse.js");
        const parsed = await pdfParse(buffer);
        text = parsed.text;
      } else if (
        fileName.endsWith(".docx") ||
        fileName.endsWith(".doc") ||
        file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
        file.type === "application/msword"
      ) {
        const result = await mammoth.extractRawText({ buffer });
        text = result.value;
      } else {
        return NextResponse.json(
          { error: "Unsupported file format. Please upload a valid PDF, DOC, or DOCX file." },
          { status: 400 }
        );
      }
    } catch (e: any) {
      console.error("Extraction error:", e?.message);
      return NextResponse.json(
        {
          error:
            "Text extraction failed. The file may be corrupted, password-protected, or an image-only scan with no extractable text.",
        },
        { status: 400 }
      );
    }

    // ── Minimum content check ─────────────────────────────
    const cleanText = text.replace(/\s+/g, " ").trim();
    if (cleanText.length < 80) {
      return NextResponse.json(
        {
          error:
            "No readable text found in this document. If it is a scanned PDF, the text cannot be extracted automatically. Please use a text-based PDF or DOCX file.",
        },
        { status: 400 }
      );
    }

    const normalizedText = cleanText.toLowerCase();

    // ── Resume signals ────────────────────────────────────
    const hasEmail = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(text);
    // Matches standard phone number formats (e.g., +1-555-234-5678, +91 9876543210, (555) 234-5678, 9876543210)
    const hasPhone = /(?:(?:\+?\d{1,3}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}|\b\d{10}\b)/.test(text);
    const hasLinkedIn = /linkedin\.com\/in\//i.test(text);
    const hasGithub = /github\.com\//i.test(text);

    const hasEducation = /\b(education|academic background|academics|degree|b\.?tech|b\.?e\b|bachelor|bachelors|master|masters|mba|b\.?sc|m\.?sc|diploma|university|college|cgpa|gpa)\b/i.test(normalizedText);
    const hasExperience = /\b(work experience|professional experience|employment history|work history|internship|internships|worked at|experience)\b/i.test(normalizedText);
    const hasSkills = /\b(technical skills|skills|technologies|programming languages|key skills|core competencies|tools & technologies)\b/i.test(normalizedText);
    const hasProjects = /\b(projects|academic projects|personal projects|capstone project|portfolio)\b/i.test(normalizedText);
    const hasSummary = /\b(professional summary|career summary|career objective|profile summary|about me|summary)\b/i.test(normalizedText);
    const hasCertifications = /\b(certifications?|certified|credentials?|licenses?|coursera|udemy|nptel|edx)\b/i.test(normalizedText);
    const hasAchievements = /\b(award|awards|achievement|achievements|honor|honors|honour|scholarship|rank|topper|winner)\b/i.test(normalizedText);

    // Count core resume sections
    const coreSectionsCount = [hasEducation, hasExperience, hasSkills, hasProjects].filter(Boolean).length;
    const hasContact = hasEmail || hasPhone;

    // A valid resume must have at least one contact method (email or phone)
    // AND at least two core sections (out of Education, Experience, Skills, Projects)
    // OR at least 3 core sections even if contact details are missing/unparsed
    const isValidResume = (hasContact && coreSectionsCount >= 2) || coreSectionsCount >= 3;

    if (!isValidResume) {
      return NextResponse.json(
        {
          error: "This file does not appear to be a valid resume. Please upload your resume.",
          reason: "A valid resume must contain contact details (email or phone) and recognizable sections such as Education, Experience, Skills, or Projects.",
        },
        { status: 400 }
      );
    }

    // ── 1. Contact Info (10 pts) ──────────────────────────
    let contactScore = 0;
    if (hasEmail) contactScore += 5;
    if (hasPhone) contactScore += 5;

    // ── 2. Section Headings (10 pts) ─────────────────────
    const detectedSections: Record<string, "PRESENT" | "MISSING"> = {
      "Contact Information": hasEmail || hasPhone ? "PRESENT" : "MISSING",
      "Professional Summary": hasSummary ? "PRESENT" : "MISSING",
      "Education": hasEducation ? "PRESENT" : "MISSING",
      "Experience / Internship": hasExperience ? "PRESENT" : "MISSING",
      "Skills": hasSkills ? "PRESENT" : "MISSING",
      "Projects": hasProjects ? "PRESENT" : "MISSING",
      "Certifications": hasCertifications ? "PRESENT" : "MISSING",
    };

    const presentCount = Object.values(detectedSections).filter((v) => v === "PRESENT").length;
    const sectionScore = Math.min(10, presentCount * Math.ceil(10 / 7));

    // ── 3. Structure (15 pts) ─────────────────────────────
    // A well-structured resume has an orderly flow of sections
    let structureScore = 15;
    if (!hasEducation && !hasExperience) structureScore -= 8;         // no core content
    else if (!hasEducation && !hasProjects) structureScore -= 5;      // nothing beyond experience
    else if (!hasSkills && !hasExperience) structureScore -= 4;       // no skills or experience
    if (!hasSummary) structureScore -= 3;                             // no opening summary
    if (!hasProjects && !hasExperience) structureScore -= 3;          // no evidence of work
    structureScore = Math.max(0, structureScore);

    // ── 4. Text Extractability (15 pts) ──────────────────
    let textExtractability = 15;
    if (cleanText.length < 300) textExtractability -= 5;
    else if (cleanText.length < 600) textExtractability -= 2;

    // ── 5. Formatting (15 pts) ───────────────────────────
    let formattingScore = 15;
    const formattingFindings: { label: string; ok: boolean; warn: boolean; desc: string }[] = [];

    formattingFindings.push({
      label: "Text is extractable",
      ok: true,
      warn: false,
      desc: "Document text was parsed successfully by the ATS engine.",
    });

    const bulletCount = (text.match(/[•·▪▸◆\-]\s/g) || []).length;
    if (bulletCount > 5) {
      formattingFindings.push({ label: "Good use of bullet points", ok: true, warn: false, desc: "Bullet points help ATS parse responsibilities clearly." });
    } else {
      formattingFindings.push({ label: "Few or no bullet points", ok: false, warn: true, desc: "Consider using bullet points to describe responsibilities and achievements." });
      formattingScore -= 4;
    }

    const hasTableHint = /(table|cell|\|\s*\w+\s*\|)/i.test(cleanText.slice(0, 1000));
    if (hasTableHint) {
      formattingFindings.push({ label: "Table layout may be present", ok: false, warn: true, desc: "Complex tables can confuse some ATS systems. Use a single-column layout if possible." });
      formattingScore -= 2;
    }

    const lineCount = text.split("\n").length;
    if (lineCount < 15) {
      formattingFindings.push({ label: "Very short document", ok: false, warn: true, desc: "This resume appears very short. A typical resume is 1–2 pages." });
      formattingScore -= 3;
    } else {
      formattingFindings.push({ label: "Sufficient document length", ok: true, warn: false, desc: "The resume has appropriate content length." });
    }

    if (hasLinkedIn) formattingFindings.push({ label: "LinkedIn profile included", ok: true, warn: false, desc: "Including your LinkedIn URL adds credibility." });
    if (hasGithub) formattingFindings.push({ label: "GitHub profile included", ok: true, warn: false, desc: "A GitHub profile is highly valued for technical roles." });

    formattingScore = Math.max(0, formattingScore);

    // ── 6. Keyword Matching (15 pts) ─────────────────────
    const targetDict = findKeywordDict(targetRole);
    const detectedKeywords: string[] = [];
    const missingKeywords: string[] = [];

    targetDict.forEach((kw) => {
      if (normalizedText.includes(kw.toLowerCase())) detectedKeywords.push(kw);
      else missingKeywords.push(kw);
    });

    const matchPercentage = Math.round((detectedKeywords.length / targetDict.length) * 100);
    const keywordScore = Math.min(15, Math.round(15 * (detectedKeywords.length / targetDict.length)));

    // ── 7. Experience / Projects (10 pts) ────────────────
    let expScore = 10;
    const hasActionVerbs = /(developed|managed|created|led|designed|implemented|improved|increased|reduced|built|deployed|optimized|integrated|automated|mentored|coordinated|established)/i.test(normalizedText);
    const hasNumbers = /\b\d+(\s*%|\s*lakh|\s*crore|\s*k|\s*m|\s*years?|\s*months?|\s*projects?)?\b/i.test(normalizedText);

    if (!hasActionVerbs) expScore -= 4;
    if (!hasNumbers) expScore -= 3;
    expScore = Math.max(0, expScore);

    // ── 8. Readability (10 pts) ───────────────────────────
    const wordCount = cleanText.split(/\s+/).length;
    let readabilityScore = 10;
    if (wordCount < 100) readabilityScore -= 4;
    else if (wordCount < 200) readabilityScore -= 2;
    if (wordCount > 1500) readabilityScore -= 2;
    readabilityScore = Math.max(0, readabilityScore);

    // ── Total ATS Score ───────────────────────────────────
    const totalScore = Math.min(
      100,
      contactScore + sectionScore + structureScore + textExtractability + formattingScore + keywordScore + expScore + readabilityScore
    );

    // ── Job Description Match (if provided) ──────────────
    let jdMatchScore: number | null = null;
    let jdMatchedKeywords: string[] = [];
    let jdMissingKeywords: string[] = [];

    if (jobDescription.trim().length > 30) {
      const jdWords = jobDescription.toLowerCase().match(/\b\w{3,}\b/g) || [];
      const uniqueJdWords = [...new Set(jdWords)].filter(
        (w) => !["the", "and", "for", "with", "you", "our", "are", "will", "this", "that", "have", "from"].includes(w)
      );
      let matched = 0;
      uniqueJdWords.forEach((w) => {
        if (normalizedText.includes(w)) {
          matched++;
          jdMatchedKeywords.push(w);
        } else {
          jdMissingKeywords.push(w);
        }
      });
      jdMatchScore = Math.round((matched / Math.max(uniqueJdWords.length, 1)) * 100);
      // Limit lists for display
      jdMatchedKeywords = jdMatchedKeywords.slice(0, 20);
      jdMissingKeywords = jdMissingKeywords.slice(0, 20);
    }

    // ── Strengths & Improvements ──────────────────────────
    const strengths: string[] = [];
    const improvements: string[] = [];

    if (hasEmail && hasPhone) strengths.push("Contact information (email and phone) is clearly present.");
    else if (hasEmail) improvements.push("Add a phone number alongside your email address.");
    else improvements.push("Add both a phone number and email address to your contact section.");

    if (hasLinkedIn) strengths.push("LinkedIn profile URL included — boosts credibility.");
    if (hasGithub) strengths.push("GitHub profile URL included — valuable for technical roles.");

    if (textExtractability === 15) strengths.push("Resume text extracts cleanly — ATS-friendly format.");

    if (hasActionVerbs && hasNumbers) strengths.push("Experience/project descriptions use action verbs and quantifiable metrics.");
    else if (!hasActionVerbs) improvements.push("Use strong action verbs (e.g., 'developed', 'implemented', 'led') in your experience descriptions.");
    if (!hasNumbers && (hasExperience || hasProjects)) improvements.push("Add quantifiable results to your experience or projects (e.g., 'Reduced load time by 30%', 'Built a system with 10,000 users').");

    if (matchPercentage >= 60) strengths.push(`Strong keyword match for ${targetRole} — ${matchPercentage}% of target skills found.`);
    else if (matchPercentage < 40) improvements.push(`Low keyword alignment (${matchPercentage}%) for ${targetRole}. Consider adding: ${missingKeywords.slice(0, 4).join(", ")}.`);

    if (!hasSummary) improvements.push("Add a brief professional summary (2–3 sentences) at the top of your resume.");
    if (!hasCertifications && (hasExperience === false)) improvements.push("For fresher resumes, add relevant certifications or online course completions to strengthen your profile.");
    if (bulletCount < 5) improvements.push("Use bullet points to describe roles/projects instead of paragraphs — easier for ATS to parse.");

    if (wordCount < 200) improvements.push("Your resume is very short. A standard resume for a fresher should be at least 400–600 words.");
    if (hasProjects && hasActionVerbs && hasCertifications) strengths.push("Good mix of projects, action-oriented descriptions, and certifications.");

    // ── Build report ──────────────────────────────────────
    const report = {
      fileType: file.type,
      wordCount,
      resumeValidationResult: `✓ Verified Resume (${coreSectionsCount}/4 core sections detected)`,
      detectedSections,
      contactInformation: {
        email: hasEmail,
        phone: hasPhone,
        linkedin: hasLinkedIn,
        github: hasGithub,
      },
      keywordMatches: {
        targetKeywords: targetDict,
        detectedKeywords,
        missingKeywords,
        matchPercentage,
      },
      ...(jdMatchScore !== null && {
        jobDescriptionMatch: {
          matchScore: jdMatchScore,
          matchedKeywords: jdMatchedKeywords,
          missingKeywords: jdMissingKeywords,
        },
      }),
      formattingFindings,
      atsScore: totalScore,
      scoreBreakdown: {
        contactInformation: contactScore,
        structure: structureScore,
        sectionHeadings: sectionScore,
        textExtractability,
        formatting: formattingScore,
        targetKeywords: keywordScore,
        experienceProjects: expScore,
        readability: readabilityScore,
      },
      strengths,
      improvements,
    };

    return NextResponse.json({ report }, { status: 200 });
  } catch (error: any) {
    console.error("Resume analysis error:", error);
    return NextResponse.json(
      { error: "We couldn't complete the analysis. Please try again." },
      { status: 500 }
    );
  }
}
