import { DomainError } from '../core/domain.js';
import { writingInvocationAccounting } from './model-invocation-observer.js';
import type { Lease } from '../core/types.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BookRepairWorkInput } from '../book-closure/repair-work-types.js';
import type { BookRepairWorkProviderHooks } from './book-repair-work-provider.js';
import { bookRepairWorkPacketImage, buildBookRepairWorkPacket, validateBookRepairWorkRawOutput, validateBookRepairWorkWire } from './book-repair-work-wire.js';

/** The current writing lease owns every attempt. No review request, parsed
 * writing submission or model-selected operation can stand in for this proof. */
export function createBookRepairWorkHooks(store: NovelStoreApi, lease: Lease, input: BookRepairWorkInput,
  metadata: ModelRequestMetadata, admissionFailed: (error: DomainError) => void): BookRepairWorkProviderHooks {
  const packet = buildBookRepairWorkPacket(input), frozen = structuredClone(metadata), requests = new Set<string>();
  const image = bookRepairWorkPacketImage(packet);
  if (packet.projectId !== lease.projectId || packet.jobId !== lease.jobId) throw new DomainError('BOOK_REPAIR_WORK_SCOPE_CHANGED', 'Repair work belongs to the current writing job.');
  const own = (id: string) => { if (!requests.has(id)) throw new DomainError('BOOK_REPAIR_WORK_REQUEST_UNKNOWN', 'The callback belongs to another writing operation.'); };
  return {
    async beforeRequest(preparation) {
      try {
        const prepared = preparation?.image;
        if (image ? !preparation || Object.keys(preparation).length !== 1 || !prepared || Object.keys(prepared).length !== 3
          || prepared.scopeId !== input.scopeId || prepared.readId !== `book-source-image-${input.scopeHash}` || prepared.viewHash !== image.view.hash
          : preparation !== undefined) throw new DomainError('BOOK_REPAIR_WORK_SCOPE_CHANGED', 'Repair work requires only its assigned frozen image preparation and cannot borrow another submission authority.');
        const request = store.beginBookRepairWorkRequest(lease, { scopeId: input.scopeId, metadata: frozen });
        requests.add(request.id); return request.id;
      } catch (error) { if (error instanceof DomainError) admissionFailed(error); throw error; }
    },
    async recordDelivery(id, supplied, wire) {
      own(id);
      if (JSON.stringify(supplied) !== JSON.stringify(packet)) throw new DomainError('BOOK_REPAIR_WORK_SCOPE_CHANGED', 'Repair delivery changed its fixed packet.');
      validateBookRepairWorkWire(wire, packet); store.recordBookRepairWorkDelivery(lease, id, wire);
    },
    async receiveRaw(id, raw) { own(id); validateBookRepairWorkRawOutput(raw); store.recordBookRepairWorkRaw(lease, id, raw); },
    ...writingInvocationAccounting(store, lease, own),
    async closeRequestOutput(id) { own(id); store.closeBookRepairWorkOutput(lease, id); },
  };
}
