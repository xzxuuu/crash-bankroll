import path from "node:path";
import type { NextConfig } from "next";

interface WebpackConfig {
  resolve?: {
    extensionAlias?: Record<string, string[]>;
  };
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ["@crash/shared"],
  typedRoutes: true,
  turbopack: {
    root: path.resolve(import.meta.dirname, "../..")
  },
  webpack(config: WebpackConfig) {
    config.resolve ??= {};
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"]
    };
    return config;
  }
};

export default nextConfig;
