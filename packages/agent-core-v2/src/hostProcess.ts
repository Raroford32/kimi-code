/** For the small processes beside a server, such as its supervisor, which must not load the engine. */
export { formatEntry } from '#/_base/log/formatter';
export { cgroupMemory, readOutOfMemoryKills } from '#/_base/utils/processMemory';
export { serveProcessStarter } from '#/os/backends/node-local/processStarterHost';
