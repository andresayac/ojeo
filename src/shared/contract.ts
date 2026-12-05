/**
 * The version of the contract between components and the platform: the
 * manifest's shape and what a component's code gets (window.platform and the
 * render context; docs/plugins.md). The frame says it as platform.version; a
 * plugin names the version it was written for ("platform" in its manifest),
 * and one written for a newer contract than the server knows is not loaded.
 * Changes that keep older components working do not raise it.
 */
export const PLATFORM_CONTRACT = 1;
