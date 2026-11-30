import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  // pdf-parse uses native Node.js fs/path internals that break when Next.js
  // tries to bundle them for the server runtime. Marking it as external tells
  // the bundler to leave it alone and let Node.js require() it natively.
  serverExternalPackages: ["pdf-parse", "mammoth"],
  turbopack: {
    root: path.resolve(__dirname),
  },
};

export default nextConfig;
