import { notFound } from 'next/navigation';
import { TailnetPreview } from './preview';

export default function OwnerBoxTailnetPreviewPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <TailnetPreview />;
}
