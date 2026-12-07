import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // ✅ Keep firebase-admin OUT of the webpack bundle. It loads native
  // gRPC/OpenSSL pieces that break when bundled, which makes the first import
  // throw inside a Netlify function — an HTML 500 instead of JSON.
  // Netlify installs it from node_modules at runtime instead.
  serverExternalPackages: ["firebase-admin"],

  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.alicdn.com",
      },
      {
        protocol: "https",
        hostname: "**.alibaba.com",
      },
    ],
  },
};

export default nextConfig;
