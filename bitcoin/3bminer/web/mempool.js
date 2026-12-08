// the mempool explorers: BumbleBeam's own first, mempool.space when it does not answer;
// a source that failed is skipped for 10 minutes
const MP=['https://mempool.bumblebeam.org/api','https://mempool.space/api'],MPbad={};
async function mpGet(p,j=1){for(const b of MP){if(Date.now()-(MPbad[b]||0)<6e5&&b!=MP[MP.length-1])continue;try{const r=await fetch(b+p,AbortSignal.timeout?{signal:AbortSignal.timeout(5000)}:{});if(!r.ok)throw 0;return j?await r.json():await r.text()}catch(e){MPbad[b]=Date.now()}}return null}
