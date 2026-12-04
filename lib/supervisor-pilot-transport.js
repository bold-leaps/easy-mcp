'use strict';

// Explicit single-supervisor pilot transport. The receiver fence is the
// side-effect boundary: durable acceptance happens before delivery, and an
// ambiguous delivery is never replayed automatically.

class SupervisorPilotTransport {
  constructor({ receiverFence, lease = null, contextProvider = () => ({}), deliver, asyncDelivery = false } = {}) {
    if (!receiverFence || typeof receiverFence.accept !== 'function' || typeof deliver !== 'function') throw new Error('receiverFence and deliver are required');
    this.receiverFence = receiverFence;
    this.lease = lease;
    this.contextProvider = contextProvider;
    this.deliver = deliver;
    this.asyncDelivery = asyncDelivery === true;
  }

  send({ intent, owner_id, fence_generation, runtime_fence = null, now } = {}) {
    if (this.asyncDelivery) return this.sendAsync({ intent, owner_id, fence_generation, runtime_fence, now });
    this._assertLease(owner_id, fence_generation);
    const context = this.contextProvider({ intent, owner_id, fence_generation, runtime_fence });
    const receipt = this.receiverFence.accept({ intent, context, now });
    if (receipt.duplicate) throw new Error('pilot_receipt_already_accepted; reconciliation required, delivery not replayed');
    const delivery = this.deliver({ intent, receipt, context });
    if (delivery == null || typeof delivery !== 'object') throw new Error('pilot delivery returned no receipt');
    return this._receipt(receipt, delivery);
  }

  async sendAsync({ intent, owner_id, fence_generation, runtime_fence = null, now } = {}) {
    this._assertLease(owner_id, fence_generation);
    const context = await this.contextProvider({ intent, owner_id, fence_generation, runtime_fence });
    const receipt = this.receiverFence.accept({ intent, context, now });
    if (receipt.duplicate) throw new Error('pilot_receipt_already_accepted; reconciliation required, delivery not replayed');
    const delivery = await this.deliver({ intent, receipt, context });
    if (delivery == null || typeof delivery !== 'object') throw new Error('pilot delivery returned no receipt');
    return this._receipt(receipt, delivery);
  }

  _assertLease(owner_id, fence_generation) {
    if (this.lease) this.lease.assertCurrent({ owner_id, fence_generation });
  }

  _receipt(receipt, delivery) {
    const result = { ...receipt };
    for (const field of ['task_id', 'request_id', 'target_signature', 'delivery_state', 'transport_state']) {
      if (Object.prototype.hasOwnProperty.call(delivery, field)) result[field] = delivery[field];
    }
    return result;
  }
}

module.exports = { SupervisorPilotTransport };
