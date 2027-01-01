# Set up v0.1.0 release publishing flow

**Goal:** Publish the plugin as Workstreams v0.1.0 on npm and list it in the Paseo registry.

**Status:** v0.1.0 is live on npm and approved for the registry. The listing page goes live when the registry's publish job finishes.

**Key facts**
- Plugin ID `workstreams`, npm package `paseo-plugin-workstreams`, repo `jmgilman/workstreams`.
- To release: merge the release-please PR. The tag triggers `release.yml`, which publishes to npm through trusted publishing.
- The registry checks npm for new versions twice a day and reviews them itself; no new submission is needed per release.
- Registry ID `jmgilman/workstreams`. Listing: https://paseo.sh/plugins/jmgilman/workstreams

**Blockers:** None.
