# Changelog

## [0.3.1](https://github.com/yuchenfei/dsh-tui-hermes/compare/v0.3.0...v0.3.1) (2026-12-14)


### Bug Fixes

* **session:** book cumulative usage deltas across turns and tool steps ([5036aaa](https://github.com/yuchenfei/dsh-tui-hermes/commit/5036aaa99833754846e3f999e05bb463500602b1))
* **session:** clear pending previews when messages are claimed ([be24144](https://github.com/yuchenfei/dsh-tui-hermes/commit/be2414418c1fe0b5d4c8e43bab38cf3a24972528))

## [0.3.0](https://github.com/yuchenfei/dsh-tui-hermes/compare/v0.2.0...v0.3.0) (2026-12-08)


### Features

* **rewind:** add conversation rewind via non-destructive branch-before-anchor ([26551ce](https://github.com/yuchenfei/dsh-tui-hermes/commit/26551ce0f2506c3b29b39e16e9a0006fcfdc647c))

## [0.2.0](https://github.com/yuchenfei/dsh-tui-hermes/compare/dsh-tui-hermes-v0.1.0...dsh-tui-hermes-v0.2.0) (2026-12-08)


### Features

* **backend:** add Hermes detection and host admission support ([1876495](https://github.com/yuchenfei/dsh-tui-hermes/commit/1876495d6a59aea873501e547eec901d7e7ad1d3))
* **hermes:** add shared gateway client and live session support ([0ceeb00](https://github.com/yuchenfei/dsh-tui-hermes/commit/0ceeb0077a221ad25e296ffc343a7428b7b9eb05))
* **plugin:** scaffold Hermes backend package for dsh-TUI ([6e53842](https://github.com/yuchenfei/dsh-tui-hermes/commit/6e53842d9a6a10098b50baa30bbb1fe7fc5e7e37))
* **presentation:** format skill/memory/delegate results and map todo_list to todo.write ([288164d](https://github.com/yuchenfei/dsh-tui-hermes/commit/288164d4cbfb353e40cf11dac8139ca2c4b7e8a6))
* **session:** add Hermes capabilities, history, and session catalog ([375d004](https://github.com/yuchenfei/dsh-tui-hermes/commit/375d0049aca2099ad2c0f4308ade76c6c626d1b8))
* **session:** forward filtered client environment on session creation ([eb5592a](https://github.com/yuchenfei/dsh-tui-hermes/commit/eb5592a74d2d5137f65d99041019db5225b0b4a4))
* **session:** present Hermes tool calls and results as structured cards ([70eff79](https://github.com/yuchenfei/dsh-tui-hermes/commit/70eff79c19db511f311f55e367abd2ddb3d5381d))
* **subagents:** add canonical history paging, child-lane tools, and steer messages ([6bc558d](https://github.com/yuchenfei/dsh-tui-hermes/commit/6bc558d010c959dca073462be41e9cf6df7c54f8))


### Bug Fixes

* **detect:** streamline gateway executable detection and fallback lookup ([b87273e](https://github.com/yuchenfei/dsh-tui-hermes/commit/b87273ec43bd6004cbe03ae2624e187307c966da))
* **gateway:** advertise client capabilities and normalize message IDs ([25a2808](https://github.com/yuchenfei/dsh-tui-hermes/commit/25a2808b992613f0621a386897f7d850ee6c77d4))
* **session:** exclude thinking spinner frames from reasoning ([0c3708d](https://github.com/yuchenfei/dsh-tui-hermes/commit/0c3708da97f96cae3d4df95fade7b7747dcdbb2d))
* **session:** order submission events and inputs consistently ([810dbd1](https://github.com/yuchenfei/dsh-tui-hermes/commit/810dbd10e2d9fe350d1d4fba1d177676ad902902))
* **session:** preserve cache token usage across Hermes turns ([d90bdec](https://github.com/yuchenfei/dsh-tui-hermes/commit/d90bdecd3edfc7ec85349d69e1d7dfb046861ab1))
* **session:** preserve structured tool failures and wrapped results ([7cb0ba3](https://github.com/yuchenfei/dsh-tui-hermes/commit/7cb0ba36853fea9c69ac1feed7a706241e25e934))
* **session:** restore compaction history and clear stale compaction state ([16109a4](https://github.com/yuchenfei/dsh-tui-hermes/commit/16109a4607db92c6752e0bc14d7170e9e76a38f2))
* **session:** restore historical tool outputs and replay delegation notices as subagent events ([4e09abb](https://github.com/yuchenfei/dsh-tui-hermes/commit/4e09abbfe3d1ee230d5d796b7bd8b07efa520adb))
