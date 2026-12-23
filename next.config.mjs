/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Keep these out of the server bundle: ffmpeg-static / ffprobe-static resolve
  // paths to native binaries, and tesseract.js starts a worker from its own files,
  // which crashes the whole server if they have been bundled away.
  serverExternalPackages: ["ffmpeg-static", "ffprobe-static", "tesseract.js", "@anthropic-ai/sdk"],
  eslint: {
    // Linting is run explicitly via `npm run lint`; don't fail production builds on it.
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
