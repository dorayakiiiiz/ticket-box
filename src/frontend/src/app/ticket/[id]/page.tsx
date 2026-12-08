import { redirect } from 'next/navigation';

// Legacy mock ticket route removed for security; redirect to authenticated tickets page
export default function LegacyTicketRedirectPage() {
  redirect('/my-tickets');
}
