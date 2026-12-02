import { stageReviewHttp } from '@/lib/stage-review-http';
export const dynamic = 'force-dynamic';
export const GET = (request: Request) => stageReviewHttp(request, true);
export const POST = (request: Request) => stageReviewHttp(request, true);
