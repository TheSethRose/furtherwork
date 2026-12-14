import { ReviewDetailView } from "../../../features/review/review-detail-view";

export default async function ReviewPage({
  params,
}: {
  params: Promise<{ reviewId: string }>;
}) {
  const { reviewId } = await params;
  return <ReviewDetailView reviewId={reviewId} />;
}
