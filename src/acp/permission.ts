export interface CancelledPermission {
  outcome: {
    outcome: 'cancelled';
  };
}

export function cancelledPermission(): CancelledPermission {
  return { outcome: { outcome: 'cancelled' } };
}
