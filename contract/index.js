'use strict';
// Standalone HotPocket entry point for xahau-hub (no cluster manager).
// Keep this file minimal: `update` can replace app.js but never this file.
const HotPocket = require('hotpocket-nodejs-contract');

const contract = async (ctx) => {
    let app;
    try {
        delete require.cache[require.resolve('./app.js')];
        app = require('./app.js');
    } catch (e) {
        console.error('[index] failed to load app.js:', e.message);
        return;
    }
    try { await app.run(ctx); } catch (e) { console.error('[index] run error:', e.message); }
};

const hpc = new HotPocket.Contract();
hpc.init(contract);
