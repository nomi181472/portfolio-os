/** @type {import('next').NextConfig} */
const deploymentId =
  process.env.NEXT_PUBLIC_DEPLOYMENT_ID ||
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ||
  'v12';

const deploymentTimestamp =
  process.env.NEXT_PUBLIC_DEPLOYMENT_TIMESTAMP ||
  Date.now().toString();

const nextConfig = {
  output: 'standalone',
  env: {
    NEXT_PUBLIC_DEPLOYMENT_ID: deploymentId,
    NEXT_PUBLIC_DEPLOYMENT_TIMESTAMP: deploymentTimestamp,
  },
  images: {
    // Allowlisted hosts used by portfolio media & GitHub raw assets.
    // Forks using another CDN or host should add it explicitly here.
    remotePatterns: [
      { protocol: 'https', hostname: 'raw.githubusercontent.com' },
      { protocol: 'https', hostname: 'avatars.githubusercontent.com' },
      { protocol: 'https', hostname: 'nomanali.online' },
      { protocol: 'https', hostname: '**.nomanali.online' },
    ],
  },
  outputFileTracingIncludes: {
    '/api/**/*': ['./portfolio.db', './public/data/vectors.json'],
  },
  experimental: { optimizePackageImports: ['react-markdown'] },
  async redirects() {
    return [
      {
        source: '/admin/dashboard',
        destination: '/analytics',
        permanent: true,
      },
      {
        source: '/admin/login',
        destination: '/analytics/login',
        permanent: true,
      },
      {
        source: '/admin',
        destination: '/analytics',
        permanent: true,
      },
    ];
  },
};
export default nextConfig;
