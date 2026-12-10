import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validatePluginCatalog } from '../packages/plugin-contract/dist/index.js';

const directory = 'catalog/host-contracts';

export function hostContractCatalogPath(hostContract) {
  assert.match(hostContract ?? '', /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/u,
    'Use an exact Host contract version');
  return directory + '/' + hostContract + '.json';
}

export function parseHostContractCatalog(bytes, hostContract) {
  const catalog = JSON.parse(bytes);
  const validation = validatePluginCatalog(catalog);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  for (const plugin of catalog.plugins) for (const version of plugin.versions) {
    assert.equal(version.contractVersion, hostContract, 'Catalog version must declare the exact target Host contract');
  }
  return catalog;
}

export async function readHostContractCatalogs(root) {
  const names = await readdir(join(root, directory)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  return new Map(await Promise.all(names.filter(name => name.endsWith('.json')).map(async name => {
    const contract = name.slice(0, -'.json'.length);
    const bytes = await readFile(join(root, hostContractCatalogPath(contract)), 'utf8');
    return [contract, parseHostContractCatalog(bytes, contract)];
  })));
}
