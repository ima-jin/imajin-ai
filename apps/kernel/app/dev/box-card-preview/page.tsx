import { notFound } from 'next/navigation';
import { BoxCardPreview } from './preview';

export default function BoxCardPreviewPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <BoxCardPreview />;
}
