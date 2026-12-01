// Loaded into the API's process (node --require) by browser tests that move its clock: Date.now runs on by what the
// test sends over the IPC channel ({ clock: ms }, stack.js st.clock(ms)). Only Date.now: timers keep real time
'use strict';
const real = Date.now;
let off = 0;
Date.now = () => real() + off;
process.on('message', (m) => { if (m && typeof m.clock === 'number') off += m.clock; });
