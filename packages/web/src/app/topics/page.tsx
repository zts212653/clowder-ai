import { WorkTopicList } from '@/components/work-topic/WorkTopicList';
import './work-topic-overview.css';

export const dynamic = 'force-dynamic';

/** Discoverable default-UI entry for work topics (no appearance theme needed). */
export default function TopicsPage() {
  return <WorkTopicList />;
}
