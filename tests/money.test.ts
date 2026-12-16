import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, formatMoney, add, sub, divRound, percentBps, convert, money, MoneyError } from '../src/engine/money.ts';

test('parses plain, comma and Arabic-Indic amounts exactly', () => {
  assert.equal(parseAmount('120', 'EGP').minor, 12000n);
  assert.equal(parseAmount('1,500.50', 'EGP').minor, 150050n);
  assert.equal(parseAmount('١٢٠٫٥', 'EGP').minor, 12050n);
  assert.equal(parseAmount('٢٬٠٠٠', 'EGP').minor, 200000n);
});

test('rejects precision loss instead of rounding silently', () => {
  assert.throws(() => parseAmount('1.234', 'EGP'), (e: MoneyError) => e.code === 'TOO_MANY_DECIMALS');
  assert.throws(() => parseAmount(0.1 + 0.2, 'EGP'), (e: MoneyError) => e.code === 'TOO_MANY_DECIMALS');
  assert.equal(parseAmount('1.230', 'EGP').minor, 123n); // trailing zeros are fine
  assert.throws(() => parseAmount('abc', 'EGP'), (e: MoneyError) => e.code === 'INVALID_AMOUNT');
  assert.throws(() => parseAmount(NaN, 'EGP'), (e: MoneyError) => e.code === 'INVALID_AMOUNT');
});

test('no floating point drift: 0.1 + 0.2 === 0.3 in minor units', () => {
  const total = add(parseAmount('0.10', 'EGP'), parseAmount('0.20', 'EGP'));
  assert.equal(total.minor, parseAmount('0.30', 'EGP').minor);
});

test('currency mixing is refused', () => {
  assert.throws(() => add(money(1n, 'EGP'), money(1n, 'USD')), (e: MoneyError) => e.code === 'CURRENCY_MISMATCH');
});

test('formatting: English, Arabic, Arabic digits, negatives', () => {
  assert.equal(formatMoney(money(120000n, 'EGP')), 'EGP 1,200.00');
  assert.equal(formatMoney(money(12000n, 'EGP'), { lang: 'ar' }), '120.00 جنيه');
  assert.equal(formatMoney(money(-5n, 'EGP')), 'EGP -0.05');
  assert.equal(formatMoney(money(123456789n, 'EGP'), { lang: 'ar', digits: 'arabic' }), '١٬٢٣٤٬٥٦٧٫٨٩ جنيه');
});

test('rounding is half away from zero', () => {
  assert.equal(divRound(money(1000n, 'EGP'), 3n).minor, 333n);
  assert.equal(divRound(money(1001n, 'EGP'), 2n).minor, 501n);
  assert.equal(divRound(money(-1001n, 'EGP'), 2n).minor, -501n);
  assert.equal(percentBps(money(100000n, 'EGP'), 1500n).minor, 15000n);
});

test('conversion uses explicit rate and target scale', () => {
  // 10.00 USD at 50.5 EGP/USD = 505.00 EGP
  assert.equal(convert(parseAmount('10', 'USD'), 'EGP', '50.5').minor, 50500n);
  // 1.000 KWD at 160.25 EGP/KWD = 160.25 EGP
  assert.equal(convert(parseAmount('1', 'KWD'), 'EGP', '160.25').minor, 16025n);
  assert.throws(() => convert(money(1n, 'USD'), 'EGP', 'x'), (e: MoneyError) => e.code === 'INVALID_RATE');
});

test('sub works', () => {
  assert.equal(sub(money(500n, 'EGP'), money(200n, 'EGP')).minor, 300n);
});
