# Releases

Versions follow [SemVer](https://semver.org) and are Git tags, such as `v0.1.0`. Jenkins runs the `release` branch. To release from `main`, update the [changelog](../CHANGELOG.md), commit, then:

```powershell
git tag v0.2.0
git push origin main v0.2.0 main:release
```
