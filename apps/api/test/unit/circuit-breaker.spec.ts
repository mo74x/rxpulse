import { CircuitBreaker, CircuitOpenError } from '../../src/adapters/circuit-breaker';

describe('CircuitBreaker', () => {
  it('opens after consecutive failures, blocks calls while open, and closes after a successful half-open probe', async () => {
    const breaker = new CircuitBreaker({
      name: 'SmsAdapter',
      failureThreshold: 3,
      resetTimeoutMs: 50,
    });

    const fail = () => breaker.execute(async () => { throw new Error('503'); });

    await expect(fail()).rejects.toThrow('503');
    await expect(fail()).rejects.toThrow('503');
    expect(breaker.getState()).toBe('CLOSED');

    // 3rd consecutive failure trips the circuit
    await expect(fail()).rejects.toThrow('503');
    expect(breaker.getState()).toBe('OPEN');

    // Immediate call fails fast with CircuitOpenError without invoking fn
    const spy = jest.fn();
    await expect(breaker.execute(spy)).rejects.toThrow(CircuitOpenError);
    expect(spy).not.toHaveBeenCalled();

    // Wait for cooldown -> transitions to HALF_OPEN
    await new Promise((r) => setTimeout(r, 60));
    expect(breaker.getState()).toBe('HALF_OPEN');

    // Successful probe resets to CLOSED
    const result = await breaker.execute(async () => 'ok');
    expect(result).toBe('ok');
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('re-opens immediately if the half-open probe fails', async () => {
    const breaker = new CircuitBreaker({
      name: 'EmailAdapter',
      failureThreshold: 1,
      resetTimeoutMs: 30,
    });

    await expect(breaker.execute(async () => { throw new Error('down'); })).rejects.toThrow('down');
    expect(breaker.getState()).toBe('OPEN');

    await new Promise((r) => setTimeout(r, 40));
    expect(breaker.getState()).toBe('HALF_OPEN');

    await expect(breaker.execute(async () => { throw new Error('still down'); })).rejects.toThrow('still down');
    expect(breaker.getState()).toBe('OPEN');
  });
});