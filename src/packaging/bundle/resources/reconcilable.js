import EventEmitter from 'node:events';

import { getCurrentResourceScope } from './resource-scope.js';
import { normalizeRuntimeConfig } from './runtime-config.js';

class ReconcilableEmitter extends EventEmitter {}

/**
 * @typedef {('DESTROYED'|'DESTROYING'|'STABLE'|'RECONCILING'|'UNPROVISIONED')} StatusEnum
 */

/**
 * @type {Object<StatusEnum,StatusEnum>}
 */
const Status = {
  DESTROYED: 'DESTROYED',
  DESTROYING: 'DESTROYING',
  STABLE: 'STABLE',
  RECONCILING: 'RECONCILING',
  // special status just for wharfie-resources
  MIGRATING: 'MIGRATING',
  UNPROVISIONED: 'UNPROVISIONED',
  DRIFTED: 'DRIFTED',
};

/**
 * @typedef {('WHARFIE_STATUS'|'WHARFIE_ERROR')} EventEnum
 */

/**
 * @type {Object<EventEnum,EventEnum>}
 */
const Events = {
  WHARFIE_STATUS: 'WHARFIE_STATUS',
  WHARFIE_ERROR: 'WHARFIE_ERROR',
};

/**
 * @typedef ReconcilableOptions
 * @property {string} name - name.
 * @property {StatusEnum} [status] - status.
 * @property {Reconcilable[]} [dependsOn] - dependsOn.
 * @property {import('node:events').EventEmitter} [emitter] - Compatibility alias for the scoped telemetry emitter.
 * @property {import('./runtime-config.js').WharfieRuntimeConfig} [runtime] - Structured runtime configuration.
 */

class Reconcilable {
  /**
   * @param {ReconcilableOptions} options - Reconcilable Class Options
   */
  constructor({
    name,
    status = Status.UNPROVISIONED,
    dependsOn = [],
    emitter,
    runtime,
  }) {
    if (!name) {
      throw new Error(`${this.constructor.name} requires a name`);
    }
    this.name = name;
    this.dependsOn = dependsOn;
    this._MAX_RETRIES = 10;
    this._MAX_RETRY_TIMEOUT_SECONDS = 10;
    const resourceScope = getCurrentResourceScope();
    this.runtime = normalizeRuntimeConfig({
      runtime,
      emitter,
      scope: resourceScope,
      defaultEmitter: Reconcilable.Emitter,
    });
    this.emitter = this.runtime.telemetry;
    /**
     * @type {Error[]}
     */
    this._reconcileErrors = [];
    /**
     * @type {Error[]}
     */
    this._destroyErrors = [];
    /**
     * Set when the latest reconcile gave up, so dependents stop waiting.
     * @type {{ error: unknown } | null}
     */
    this._reconcileFailure = null;

    this.setStatus(status);
  }

  async _reconcile() {
    throw new Error('Not Implemented');
  }

  async _pre_reconcile() {}

  async _post_reconcile() {}

  isStable() {
    return this.status === Status.STABLE;
  }

  markForDestruction() {
    if (this.status === Status.DESTROYED) {
      return;
    }
    this.setStatus(Status.DESTROYING);
  }

  markForReconcile() {
    this.setStatus(Status.RECONCILING);
  }

  isDestroyed() {
    return this.status === Status.DESTROYED;
  }

  /**
   * @returns {import('node:events').EventEmitter} - Result.
   */
  getEmitter() {
    return this.emitter || Reconcilable.Emitter;
  }

  /**
   * @returns {{ telemetry: import('node:events').EventEmitter }} - Result.
   */
  getRuntimeConfig() {
    return {
      telemetry: this.getEmitter(),
    };
  }

  /**
   * @param {import('node:events').EventEmitter | undefined} emitter - emitter.
   * @returns {this} - Result.
   */
  setEmitter(emitter) {
    this.emitter = emitter ?? Reconcilable.Emitter;
    this.runtime = {
      ...(this.runtime || {}),
      telemetry: this.emitter,
    };
    return this;
  }

  /**
   * @param {StatusEnum} status - status.
   */
  setStatus(status) {
    this.status = status;
    this.dispatchStatusEvent();
  }

  dispatchStatusEvent() {
    this.getEmitter().emit(Events.WHARFIE_STATUS, this.asEvent());
  }

  /**
   * @typedef ReconcilableEvent
   * @property {string} name - name.
   * @property {string} constructor - constructor.
   * @property {import('./reconcilable.js').default.Status} status - status.
   * @returns {ReconcilableEvent} - Result.
   */
  asEvent() {
    return {
      name: this.name,
      constructor: this.constructor.name,
      status: this.status,
    };
  }

  /**
   * A group never retries because its members already do. A step says no to an
   * error that would come back every time.
   * @param {unknown} _error - Why the attempt failed.
   * @returns {boolean} - Whether to try again.
   */
  _retriesReconcile(_error) {
    return true;
  }

  async reconcile() {
    // Clear this before the first await. A group starts all of its members
    // together, so none of them can see a failure from an earlier run.
    this._reconcileFailure = null;
    try {
      await this._reconcileUntilStable();
    } catch (error) {
      this._reconcileFailure = { error };
      throw error;
    }
  }

  async _reconcileUntilStable() {
    if ([Status.DESTROYING].includes(this.status)) {
      await this.destroy();
      return;
    }
    if (
      !process.env?.WHARFIE_FORCE_RECONCILIATION &&
      [Status.STABLE].includes(this.status)
    ) {
      return;
    }
    let reconcile_attempts = 0;
    let last_error = null;
    if (this.status !== Reconcilable.Status.MIGRATING)
      this.setStatus(Status.RECONCILING);
    await this._pre_reconcile();
    this.reconcile_start = Date.now();
    while (reconcile_attempts < this._MAX_RETRIES) {
      const pending = this.dependsOn.filter(
        (dependency) => !dependency.isStable(),
      );
      const failed = pending.find((dependency) => dependency._reconcileFailure);
      if (failed?._reconcileFailure) throw failed._reconcileFailure.error;
      if (pending.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      try {
        await this._reconcile();
        this.reconcile_end = Date.now();
        this.setStatus(Status.STABLE);
        break;
      } catch (error) {
        console.trace(error);
        this.getEmitter().emit(Events.WHARFIE_ERROR, {
          name: this.name,
          constructor: this.constructor.name,
          error,
        });
        // @ts-ignore
        this._reconcileErrors.push(error);
        if (!this._retriesReconcile(error)) throw error;
        if (reconcile_attempts + 1 >= this._MAX_RETRIES) throw error;
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.floor(
              Math.random() *
                Math.min(
                  this._MAX_RETRY_TIMEOUT_SECONDS,
                  1 * Math.pow(2, reconcile_attempts),
                ),
            ) * 1000,
          ),
        );
        reconcile_attempts++;
        last_error = error;
      }
    }

    if (!this.isStable()) throw last_error;
    await this._post_reconcile();
  }

  async _destroy() {
    throw new Error('Not Implemented');
  }

  async _pre_destroy() {}

  async _post_destroy() {}

  async destroy() {
    this.setStatus(Status.DESTROYING);
    await this._pre_destroy();
    this.destroy_start = Date.now();
    let destroy_attempts = 0;
    let last_error = null;
    while (destroy_attempts < this._MAX_RETRIES) {
      try {
        await this._destroy();
        this.destroy_end = Date.now();
        this.setStatus(Status.DESTROYED);
        break;
      } catch (error) {
        // console.trace(error);
        this.getEmitter().emit(Events.WHARFIE_ERROR, {
          name: this.name,
          constructor: this.constructor.name,
          error,
        });
        // @ts-ignore
        this._destroyErrors.push(error);
        if (destroy_attempts + 1 >= this._MAX_RETRIES) throw error;
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.floor(
              Math.random() *
                Math.min(
                  this._MAX_RETRY_TIMEOUT_SECONDS,
                  1 * Math.pow(2, destroy_attempts),
                ),
            ) * 1000,
          ),
        );
        destroy_attempts++;
        last_error = error;
      }
    }
    if (!this.isDestroyed()) throw last_error;
    await this._post_destroy();
  }
}

Reconcilable.Emitter = new ReconcilableEmitter();

Reconcilable.Status = Status;
Reconcilable.Events = Events;

export default Reconcilable;
