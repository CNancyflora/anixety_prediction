import { NextResponse } from "next/server";
import os from "os";

export async function GET() {
  const interfaces = os.networkInterfaces();
  const ips: { name: string; ip: string; url: string }[] = [];

  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push({
          name,
          ip: net.address,
          url: `http://${net.address}:3000`,
        });
      }
    }
  }

  return NextResponse.json({ ips });
}
