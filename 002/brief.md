# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams v0.1.0 on npm and list it in the Paseo registry.

**Status:** Done. v0.1.0 is live on npm and listed in the Paseo registry. `paseo plugin add jmgilman/workstreams` was tested in a separate Paseo.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Blockers:** None.
