'use strict';

// Explicit single-supervisor pilot transport. The receiver fence is the
// side-effect boundary: durable acceptance happens before delivery, and an
// ambiguous delivery is never replayed automatically.

class SupervisorPilotTransport {
  constructor({ receiverFence, contextProvider = () => ({}), deliver, asyncDelivery = false } = {}) {
    if (!receiverFence || typeof receiverFence.accept !== 'function' || typeof deliver !== 'function') throw new Error('receiverFence and deliver are required');
    this.receiverFence = receiverFence;
    this.contextProvider = contextProvider;
    this.deliver = deliver;
    this.asyncDelivery = asyncDelivery === true;
  }

  send({ intent, owner_id, fence_generation, now } = {}) {
    if (this.asyncDelivery) return this.sendAsync({ intent, owner_id, fence_generation, now });
    const context = this.contextProvider({ intent, owner_id, fence_generation });
    const receipt = this.receiverFence.accept({ intent, context, now });
    if (receipt.duplicate) throw new Error('pilot_receipt_already_accepted; reconciliation required, delivery not replayed');
    const delivery = this.deliver({ intent, receipt, context });
    if (delivery == null || typeof delivery !== 'object') throw new Error('pilot delivery returned no receipt');
    return { ...receipt, ...delivery, reservation_id: receipt.reservation_id, owner_id: receipt.owner_id, attempt_id: receipt.attempt_id, fence_generation: receipt.fence_generation };
  }

  async sendAsync({ intent, owner_id, fence_generation, now } = {}) {
    const context = this.contextProvider({ intent, owner_id, fence_generation });
    const receipt = this.receiverFence.accept({ intent, context, now });
    if (receipt.duplicate) throw new Error('pilot_receipt_already_accepted; reconciliation required, delivery not replayed');
    const delivery = await this.deliver({ intent, receipt, context });
    if (delivery == null || typeof delivery !== 'object') throw new Error('pilot delivery returned no receipt');
    return { ...receipt, ...delivery, reservation_id: receipt.reservation_id, owner_id: receipt.owner_id, attempt_id: receipt.attempt_id, fence_generation: receipt.fence_generation };
  }
}

module.exports = { SupervisorPilotTransport };
