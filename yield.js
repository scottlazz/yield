function yield(settlementISO, maturityISO, coup, price, redemption, freq, basis) {
  // Validate inputs
  if (![1, 2, 4].includes(freq)) throw new Error('Invalid frequency. Use 1, 2, or 4.');
  if (![0, 1, 2, 3, 4].includes(basis)) throw new Error('Invalid basis. Use 0,1,2,3,4.');
  if (typeof coup !== 'number' || typeof price !== 'number' || typeof redemption !== 'number') {
    throw new Error('coup, price, and redemption must be numbers.');
  }

  const settle = fromISO(settlementISO);
  const mat = fromISO(maturityISO);
  if (cmpDate(settle, mat) >= 0) throw new Error('Settlement must be before maturity.');
  
  // Coupon anchor (end-of-month roll if maturity is at month-end)
  const anchorEOM = isEOM(mat);

  // If only one coupon period or less remains, use simple yield
  if (getCoupNum(freq) <= 1) {
    return yieldShortTermExcel(new Date(settlementISO), new Date(maturityISO), coup, price, redemption, freq, basis);
  }
  // Internals that mirror the C++ helpers
  function getCoupDays(freq, basis) {
    // COUPDAYS: days between coupon before settlement and after settlement
    if (basis === 1) {
      const prev = getPrevCouponDate(settle, mat, freq, anchorEOM);
      const next = addMonthsEOM(prev, 12 / freq, anchorEOM);
      return diffActual(prev, next);
    }
    return getDaysInYearForBasis(basis) / freq;
  }

  function getCoupDaysNC(freq, basis) {
    // COUPDAYSNC: days from settlement to next coupon
    const next = getNextCouponDate(settle, mat, freq, anchorEOM);
    if (basis !== 0 && basis !== 4) {
      return diffActual(settle, next);
    }
    // For 30/360 US/EU: COUPDAYS - COUPDAYBS
    return getCoupDays(freq, basis) - getCoupDayBS(freq, basis);
  }

  function getCoupNum(freq) {
    // COUPNUM: number of remaining coupon periods
    const prev = getPrevCouponDate(settle, mat, freq, anchorEOM);
    const nMonths = (mat.y - prev.y) * 12 + (mat.m - prev.m);
    return (nMonths * freq) / 12;
  }

  function getCoupDayBS(freq, basis) {
    // COUPDAYBS: days from previous coupon to settlement
    const prev = getPrevCouponDate(settle, mat, freq, anchorEOM);
    if (basis === 0) return days360US(prev, settle);
    if (basis === 4) return days360EU(prev, settle);
    return diffActual(prev, settle); // basis 1, 2, 3 use actual days here
  }

  function priceFromYield(yld) {
    const fFreq = freq;
    const E = getCoupDays(freq, basis);
    const DSC = getCoupDaysNC(freq, basis);
    const DSC_E = DSC / E;
    const N = getCoupNum(freq);
    const A = getCoupDayBS(freq, basis);

    let ret = redemption / Math.pow(1 + yld / fFreq, (N - 1) + DSC_E);
    ret -= (100 * coup / fFreq) * (A / E);

    const T1 = (100 * coup) / fFreq;
    const T2 = 1 + yld / fFreq;

    for (let k = 0; k < N; k++) {
      ret += T1 / Math.pow(T2, k + DSC_E);
    }
    return ret;
  }

  // Root-finding
  let y1 = 0.0;
  let y2 = 1.0;
  let p1 = priceFromYield(y1);
  let p2 = priceFromYield(y2);
  let yN = (y2 - y1) * 0.5;
  let pN = priceFromYield(yN);

  // Expand upper bound until it brackets price
  for (let i = 0; i < 50 && price < p2; i++) {
    y2 *= 2;
    p2 = priceFromYield(y2);
  }
  yN = y2 - (y2 - y1) * ((price - p2) / (p1 - p2));
  pN = priceFromYield(yN);

  // Iterate (limit 100 iterations or break on convergence)
  for (let iter = 0; iter < 100; iter++) {
    if (almostEqual(price, pN, Math.max(1e-10, price / 1e12))) break;

    if (price < pN) {
      y1 = yN;
      p1 = pN;
    } else {
      y2 = yN;
      p2 = pN;
    }

    // Secant-like step
    const denom = (p1 - p2);
    if (denom === 0) {
      // fallback to bisection if degenerate
      yN = 0.5 * (y1 + y2);
    } else {
      yN = y2 - (y2 - y1) * ((price - p2) / denom);
    }
    pN = priceFromYield(yN);
  }

  // Precision check
  if (Math.abs(price - pN) > Math.abs(price) / 100) {
    throw new Error('Yield not precise enough (>|1%| price error).');
  }

  return yN;
}

function fromISO(s) {
  // Parse 'YYYY-MM-DD' to a UTC date-like object
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`Invalid ISO date: ${s}`);
  const y = +m[1], mo = +m[2], d = +m[3];
  // Store as simple Y/M/D (1-based month) to avoid timezone issues
  return { y, m: mo, d };
}

function toUTCDate(o) {
  return new Date(Date.UTC(o.y, o.m - 1, o.d));
}

function cmpDate(a, b) {
  if (a.y !== b.y) return a.y - b.y;
  if (a.m !== b.m) return a.m - b.m;
  return a.d - b.d;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based, day 0 => last day of month
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
}

function isEOM(o) {
  return o.d === daysInMonth(o.y, o.m);
}

function clampDOM(y, m, d) {
  return Math.min(d, daysInMonth(y, m));
}

function addMonthsEOM(o, nMonths, anchorEOM) {
  const total = (o.y * 12 + (o.m - 1)) + nMonths;
  let y = Math.floor(total / 12);
  let m = (total % 12) + 1;
  let d = anchorEOM ? daysInMonth(y, m) : clampDOM(y, m, o.d);
  return { y, m, d };
}

function addYearsEOM(o, nYears, anchorEOM) {
  const y = o.y + nYears;
  const m = o.m;
  const d = anchorEOM ? daysInMonth(y, m) : clampDOM(y, m, o.d);
  return { y, m, d };
}

function setYearEOM(o, year, anchorEOM) {
  return addYearsEOM(o, year - o.y, anchorEOM);
}

function diffActual(a, b) {
  // Actual day count (b - a), ignoring timezones via UTC
  const da = toUTCDate(a);
  const db = toUTCDate(b);
  return Math.round((db - da) / 86400000);
}

/* ------------------------- Coupon schedule helpers ----------------------- */

function getPrevCouponDate(settle, mat, freq, anchorEOM) {
  let r = setYearEOM(mat, settle.y, anchorEOM);
  if (cmpDate(r, settle) < 0) {
    r = addYearsEOM(r, 1, anchorEOM);
  }
  while (cmpDate(r, settle) > 0) {
    r = addMonthsEOM(r, -12 / freq, anchorEOM);
  }
  // r <= settle
  return r;
}

function getNextCouponDate(settle, mat, freq, anchorEOM) {
  let r = setYearEOM(mat, settle.y, anchorEOM);
  if (cmpDate(r, settle) > 0) {
    r = addYearsEOM(r, -1, anchorEOM);
  }
  while (cmpDate(r, settle) <= 0) {
    r = addMonthsEOM(r, 12 / freq, anchorEOM);
  }
  // r > settle
  return r;
}

/* ----------------------- Day-count convention helpers -------------------- */

function getDaysInYearForBasis(basis) {
  switch (basis) {
    case 0: // US 30/360
    case 2: // Actual/360
    case 4: // EU 30/360
      return 360;
    case 1: // Actual/Actual (per coupon period, handled elsewhere)
      // Not used here (only for non-1 bases). Return 365 for completeness.
      return 365;
    case 3: // Actual/365
      return 365;
    default:
      throw new Error('Invalid basis.');
  }
}

// 30/360 US (NASD) day count between a (inclusive) and b (exclusive end), Excel-compatible.
function days360US(a, b) {
  let y1 = a.y, m1 = a.m, d1 = a.d;
  let y2 = b.y, m2 = b.m, d2 = b.d;

  const isEOMFeb = (o) => o.m === 2 && o.d === daysInMonth(o.y, 2);

  if (isEOMFeb(a)) d1 = 30;
  if (d1 === 31) d1 = 30;

  if (isEOMFeb(b) && isEOMFeb(a)) d2 = 30;
  if (d2 === 31 && (d1 === 30 || d1 === 31)) d2 = 30;

  return (y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1);
}

// 30E/360 (European) day count
function days360EU(a, b) {
  let y1 = a.y, m1 = a.m, d1 = a.d;
  let y2 = b.y, m2 = b.m, d2 = b.d;

  if (d1 === 31) d1 = 30;
  if (d2 === 31) d2 = 30;

  return (y2 - y1) * 360 + (m2 - m1) * 30 + (d2 - d1);
}

// Utility for float equality
function almostEqual(a, b, eps = 1e-12) {
  return Math.abs(a - b) <= eps;
}


function yieldShortTermExcel(settlement, maturity, rate, priceClean, redemption, freq, basis) {
  if (basis !== 0) throw new Error('This snippet assumes basis=0 (US 30/360)');

    // US 30/360 (NASD) day count
    function days360US(d1, d2) {
        let [Y1,M1,D1] = [d1.getFullYear(), d1.getMonth()+1, d1.getDate()];
        let [Y2,M2,D2] = [d2.getFullYear(), d2.getMonth()+1, d2.getDate()];

        if (D1 === 31) D1 = 30;
        // Feb end handling (NASD): if start is last day of Feb, set D1 = 30
        const isLastDayFeb = (y,m,d) => m===2 && d === new Date(y,2,0).getDate();
        if (isLastDayFeb(Y1,M1,D1)) D1 = 30;

        if (D2 === 31 && (D1 === 30 || D1 === 31)) D2 = 30;

        return 360*(Y2 - Y1) + 30*(M2 - M1) + (D2 - D1);
    }

    function addMonths(d, n) {
    const dt = new Date(d.getTime());
    const m = dt.getMonth() + n;
    dt.setMonth(m);
    // normalize day to avoid month-end rollover issues
    if (dt.getDate() !== d.getDate()) {
        dt.setDate(0); // go to last day of previous month
    }
    return dt;
    }

  // Coupon per $100 face
  const C = 100 * rate / freq;

  // Coupon schedule for E and accrued
  const nextCoupon = new Date(maturity.getTime());
  const prevCoupon = addMonths(nextCoupon, -12 / freq);

  const E   = days360US(prevCoupon, nextCoupon);
  const A   = days360US(prevCoupon, settlement); // days accrued
  const DSC = days360US(settlement, nextCoupon);

  const accrued = C * (A / E);
  const dirty   = priceClean + accrued;

  const daysInYear = 360; // basis 0

  const simpleReturn = ((redemption + C) - dirty) / dirty;
  return simpleReturn * (daysInYear / DSC); // annualized
}



console.log(yield('2025-12-31', '2032-08-31', 0.03875, 99.82379, 100, 2, 0));
console.log(yield('2020-02-15', '2028-12-31', 0.0575, 94.99, 100, 2, 0));
console.log(yield('2021-07-22', '2021-10-05', 0.03421, 99.82344, 400, 2, 0));
console.log(yield('2021-07-22', '2021-11-05', 0.03421, 99.82344, 400, 2, 0));
console.log(yield('2021-07-22', '2022-01-22', 0.03421, 99.82344, 400, 2, 0));
