import { notFound } from 'next/navigation';
import { OwnerBoxPreview } from './preview';

export default function OwnerBoxPreviewPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <OwnerBoxPreview />;
}
