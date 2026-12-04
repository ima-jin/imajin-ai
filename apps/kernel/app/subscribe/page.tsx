import SubscribeForm from './subscribe-form';
import { renderFormToken } from '@/src/lib/public-form-guard';

export const dynamic = 'force-dynamic';

export default async function SubscribePage() {
  return <SubscribeForm token={await renderFormToken('subscribe')} />;
}
