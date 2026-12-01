import { WorkTopicOverview } from '@/components/work-topic/WorkTopicOverview';
import '../work-topic-overview.css';

export const dynamic = 'force-dynamic';

/**
 * Stable deep link for one work topic (`/topics/<topicId>`).
 *
 * It is intentionally OUTSIDE the `(chat)` group: the chat layout delegates all
 * rendering to the PDL theme host, so this page keeps the topic overview usable
 * when no appearance theme (DSH) is installed. `#topic/<id>` remains the
 * canonical link that a theme may also mount.
 */
export default async function TopicOverviewPage({ params }: { params: Promise<{ topicId: string }> }) {
  const { topicId } = await params;
  return <WorkTopicOverview topicId={decodeURIComponent(topicId)} />;
}
