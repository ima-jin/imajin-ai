export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export {
  githubApiRoute as GET, githubApiRoute as POST, githubApiRoute as PUT,
  githubApiRoute as PATCH, githubApiRoute as DELETE, githubApiRoute as HEAD,
  githubApiRoute as OPTIONS,
} from '@/src/lib/github/api-route';
