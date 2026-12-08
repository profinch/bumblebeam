/* The GPU engine's rests (gpu.js rest(), a lighter load): timed here, as a worker's timers are not held back the way a
   hidden tab's own are. { id, ms } in, id out after ms. */
'use strict';
self.onmessage = function (e) { var d = e.data || {}; setTimeout(function () { self.postMessage(d.id); }, Math.max(0, Number(d.ms) || 0)); };
