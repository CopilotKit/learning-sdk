/** Lazy iterators and cloned middleware may outlive the consent that admitted them. */
export function createAdmissions() {
  type Admission = { valid: boolean };
  const subjects = new Map<string, WeakRef<Admission>>();
  // Keep a subject only while its host owns a capture handle. A finalizer from an older
  // grant must never remove a later grant for the same subject.
  const cleanup = new FinalizationRegistry<{ id: string; ref: WeakRef<Admission> }>(
    ({ id, ref }) => {
      if (subjects.get(id) === ref) subjects.delete(id);
    },
  );
  return {
    forSubject(id: string) {
      const existing = subjects.get(id)?.deref();
      if (existing) return existing;
      const admission = { valid: true };
      const ref = new WeakRef(admission);
      subjects.set(id, ref);
      cleanup.register(admission, { id, ref });
      return admission;
    },
    revoke(id: string) {
      const admission = subjects.get(id)?.deref();
      if (admission) admission.valid = false;
      subjects.delete(id);
    },
  };
}
