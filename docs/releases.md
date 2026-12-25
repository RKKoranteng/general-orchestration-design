# Releases

Versions follow [SemVer](https://semver.org) and are Git tags, such as `v0.1.0`. Jenkins runs the `release` branch.

New work goes under the unreleased version in the [changelog](../CHANGELOG.md), and its number changes only after it's released. Then pick the next one:

| Next version | When                                                        |
|--------------|-------------------------------------------------------------|
| `0.1.1`      | Only fixes                                                  |
| `0.2.0`      | New features, or changes that need target files to be edited |
| `1.0.0`      | Ready for production, as set out in the [roadmap](../ROADMAP.md) |

To release from `main`, replace "unreleased" in the changelog with the date, commit, then:

```powershell
git tag v0.1.0
git push origin main v0.1.0 main:release
```
