/** A list with a cross: the card leaves the queue and stays on the board. bb has no such icon, so it is drawn with the same lines as its own. */
export function LeaveQueueIcon({ className = "size-3.5" }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6h16M4 12h8M4 18h8M15.5 14l5 5M20.5 14l-5 5" />
    </svg>
  );
}
export const LEAVE_QUEUE_TIP = "Take out of the queue. The card stays on the board.";
