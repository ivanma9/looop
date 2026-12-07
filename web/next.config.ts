import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The shared zod contracts are TypeScript source in the monorepo.
  transpilePackages: ["@looop/shared"],
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
