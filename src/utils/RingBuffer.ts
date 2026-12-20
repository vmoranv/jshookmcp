const INITIAL_BUFFER_CAPACITY = 64;

/**
 * Fixed-capacity ring buffer with O(1) push/shift.
 * Drop-in replacement for arrays used as bounded FIFO queues.
 */
export class RingBuffer<T> {
  private capacity: number;
  private buf: (T | undefined)[];
  private head = 0;
  private tail = 0;
  private count = 0;

  /**
   * Create a bounded FIFO ring buffer with lazy backing array growth up to `capacity`.
   *
   * @param capacity - Maximum number of elements retained; must be a positive integer.
   * @throws {RangeError} When `capacity` is not a positive integer.
   */
  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('RingBuffer capacity must be a positive integer');
    }
    this.capacity = capacity;
    this.buf = Array.from<T | undefined>({
      length: Math.min(INITIAL_BUFFER_CAPACITY, capacity),
    });
  }

  get length(): number {
    return this.count;
  }

  push(item: T): void {
    // shift() uses undefined as the "buffer empty" sentinel, so storing an
    // undefined value would make the two states indistinguishable.
    if (item === undefined) {
      throw new TypeError('RingBuffer cannot store undefined values');
    }
    if (this.count === this.buf.length) {
      // Buffer full — grow by 2x up to capacity, or overwrite oldest
      if (this.buf.length < this.capacity) {
        this.grow();
      } else {
        // Overwrite oldest
        this.buf[this.tail] = item;
        this.tail = (this.tail + 1) % this.buf.length;
        this.head = (this.head + 1) % this.buf.length;
        return;
      }
    }
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) % this.buf.length;
    this.count++;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined; // allow GC
    this.head = (this.head + 1) % this.buf.length;
    this.count--;
    return item;
  }

  /** Return the oldest element without removing it (O(1)). */
  peek(): T | undefined {
    if (this.count === 0) return undefined;
    return this.buf[this.head];
  }

  /**
   * Remove all elements and shrink the backing array back to the initial chunk size.
   */
  clear(): void {
    this.buf = Array.from<T | undefined>({
      length: Math.min(INITIAL_BUFFER_CAPACITY, this.capacity),
    });
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }

  [Symbol.iterator](): Iterator<T> {
    // Iterate over a snapshot: callers that push/shift while consuming (e.g.
    // draining inside a for-of loop) would otherwise see a corrupted walk as
    // head/tail move under the iterator.
    return this.toArray()[Symbol.iterator]();
  }

  toArray(): T[] {
    const result: T[] = Array.from<T>({ length: this.count });
    for (let i = 0; i < this.count; i++) {
      result[i] = this.buf[(this.head + i) % this.buf.length] as T;
    }
    return result;
  }

  /**
   * Walk the live buffer oldest→newest, calling `fn` for each element, without
   * materializing a snapshot (O(n), no allocation). Unlike `[Symbol.iterator]`
   * this does not copy, so callers must not push/shift during the walk.
   */
  forEach(fn: (item: T, index: number) => void): void {
    for (let i = 0; i < this.count; i++) {
      const item = this.buf[(this.head + i) % this.buf.length];
      if (item !== undefined) fn(item, i);
    }
  }

  /**
   * Return the newest element matching `predicate` without materializing the
   * buffer (O(k) in the number of elements scanned, no allocation). Walks
   * newest→oldest and returns on the first match, so it is equivalent to
   * scanning `toArray()` backwards.
   */
  findLast(predicate: (item: T) => boolean): T | undefined {
    for (let i = this.count - 1; i >= 0; i--) {
      const item = this.buf[(this.head + i) % this.buf.length];
      if (item !== undefined && predicate(item)) return item;
    }
    return undefined;
  }

  map<U>(fn: (item: T, index: number) => U): U[] {
    const result: U[] = Array.from<U>({ length: this.count });
    for (let i = 0; i < this.count; i++) {
      result[i] = fn(this.buf[(this.head + i) % this.buf.length] as T, i);
    }
    return result;
  }

  private grow(): void {
    const newSize = Math.min(this.buf.length * 2, this.capacity);
    const newBuf = Array.from<T | undefined>({ length: newSize });
    for (let i = 0; i < this.count; i++) {
      newBuf[i] = this.buf[(this.head + i) % this.buf.length];
    }
    this.buf = newBuf;
    this.head = 0;
    this.tail = this.count;
  }
}
