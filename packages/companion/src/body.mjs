// F336 Phase C: the living body page. The Host-owned preload provides `clowderCompanion`; outside
// the Host the page stays empty rather than pretending to be connected.
// The world data is a module the package build writes from world.json: the static surface allows no fetch.
// 小导演 (12-15): the body is the director (living-world/engine.mjs), Landy 12-08 「直接迁移成我们的猫猫球」.
import { createBodyHostClient } from './living-world/host-client.mjs';
import { mount } from './living-world/world.mjs';
import world from './skins/xianxian-director/world.mjs';

const ATLASES = world.atlases.map(name => `./skins/xianxian-director/${name}`);

if (window.clowderCompanion) {
  mount(document.getElementById('world'), createBodyHostClient({ bridge: window.clowderCompanion }), { data: world, atlasUrls: ATLASES });
}
