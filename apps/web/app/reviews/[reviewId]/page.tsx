import { ReviewDetailView } from "../../../features/review/review-detail-view";

export const metadata = { title: "Review · Furtherwork" };

export default async function ReviewPage({
  params,
}: {
  params: Promise<{ reviewId: string }>;
}) {
  const { reviewId } = await params;
  return <ReviewDetailView reviewId={reviewId} />;
}
