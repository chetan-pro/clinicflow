/**
 * A soft hold on a slot: the run that proposes a slot holds it, so that runs waiting at the same time propose other
 * slots instead of all proposing the earliest one. It is "soft" because it books nothing: the FHIR server still checks
 * every booking, so a run that loses a race anyway gets SLOT_TAKEN and looks again, as before.
 * A run holds at most one slot. The hold lasts while that run is still working or waiting for the coordinator.
 */
export type SlotHolds = {
  /** Slots that other runs hold now. */
  heldByOthers(runId: string): Promise<ReadonlySet<string>>;
  /** Holds the slot for this run and lets go of any other slot it held. False if another run holds it. */
  claim(runId: string, slotId: string): Promise<boolean>;
};

/** Holds that live only as long as this object: for evals and tests, where one run is worked on at a time. */
export function memoryHolds(): SlotHolds {
  const holder = new Map<string, string>(); // slot ID → run ID
  return {
    async heldByOthers(runId) {
      return new Set([...holder].filter(([, run]) => run !== runId).map(([slot]) => slot));
    },
    async claim(runId, slotId) {
      const current = holder.get(slotId);
      if (current && current !== runId) return false;
      for (const [slot, run] of holder) if (run === runId) holder.delete(slot);
      holder.set(slotId, runId);
      return true;
    },
  };
}
