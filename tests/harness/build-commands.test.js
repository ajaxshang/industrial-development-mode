import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { boundaryDenial } from '../../adapters/harness/index.js';
import { boundaryDenial as coreDenial } from '../../packages/core/index.js';

const root = process.cwd();
const enforced = { mode: 'enforced' };
const call = (command, args = {}, name = 'pwsh') => ({ agent: {}, name, arguments: { command, ...args } });
const deny = (command, args, name) => boundaryDenial(call(command, args, name), enforced, root);

test('Android、鸿蒙和 iOS 的 App、组件及构建工具清理、测试', () => {
  for (const command of [
    '.\\gradlew.bat clean :app:assembleRelease --no-daemon', './gradlew :app:bundleProdRelease',
    'gradle :sdk:map:bundleReleaseAar --stacktrace', './gradlew testDebugUnitTest',
    './hvigorw assembleApp --mode project -p product=default -p buildMode=release',
    '.\\hvigorw.bat --mode module -p module=entry@default assembleHap --no-daemon',
    'hvigorw assembleHar --mode module -p module=map@default --parallel --incremental --daemon',
    './hvigorw clean assembleHsp', 'xcodebuild -workspace Demo.xcworkspace -scheme Demo -configuration Release archive -archivePath build/Demo.xcarchive',
    'xcodebuild -project Map.xcodeproj -scheme Map -sdk iphoneos -destination "generic/platform=iOS" clean build',
    'xcodebuild -exportArchive -archivePath build/Demo.xcarchive -exportPath dist/ios -exportOptionsPlist ExportOptions.plist',
    'npm run build', 'pnpm run build:release', 'yarn test', 'node --test'
  ]) assert.equal(deny(command), undefined, command);
  assert.equal(deny('./gradlew assembleDebug', { workdir: root }, 'bash'), undefined);
  assert.equal(deny('./hvigorw assembleHar', { workdir: 'sdk' }), undefined);
  assert.equal(deny('.\\gradlew.bat :地图:assembleRelease', { workdir: '安卓/地图组件' }), undefined);
  assert.ok(coreDenial(call('./gradlew build'), enforced, root));
});

test('仅复制与归档明确的构建产物', () => {
  for (const command of [
    'Copy-Item -LiteralPath app/build/outputs/apk/release/app.apk -Destination dist/demo.apk',
    'cp map/build/outputs/aar/map.aar artifacts/map.aar',
    'Copy-Item .\\build\\地图.har .\\dist\\地图组件.har', 'cp ./build/app.apk ./dist/app.apk',
    'Compress-Archive -Path entry/build/default/outputs/default/entry.hap -DestinationPath dist/app.zip',
    'zip release/sdk.zip build/map.har build/map.hsp'
  ]) assert.equal(deny(command), undefined, command);
});

test('混合写入、动态解释、未知命令、越界路径与非产物目标没有豁免', () => {
  for (const command of [
    'gradle', 'gradle --offline', 'gradle build --init-script change.gradle', 'gradle build updateVersion',
    'gradle build -Pversion=2', 'gradle -Ifoo:build', 'gradle :app::build', 'gradle wrapper', './gradlew clean; echo x > build.gradle',
    'sed -i s/1/2/ version && ./gradlew build', 'gradle build\nrm src/a', 'gradle build | tee out.txt',
    './gradlew build > src/a', 'gradle build `whoami`', 'gradle build $(echo test)',
    'hvigorw assembleHar -p module=../outside', 'hvigorw --mode module', 'hvigorw assembleApp -p versionCode=2',
    'xcodebuild archive -archivePath ../Demo.xcarchive', 'xcodebuild -scheme build', 'xcodebuild build SRCROOT=src',
    'npm run build -- --write', 'npm run build:edit', 'node --test --test-update-snapshots',
    './package.ps1', 'bash build.sh', '../gradlew build', 'C:\\tools\\gradlew.bat build', 'rm -rf build',
    'cp src/config.json dist/app.apk', 'cp build/map.har src/map.har', 'cp build/map.har dist/../src/map.har',
    'cp build/a.apk dist/app.js', 'cp build/a.apk ../dist/a.apk', 'zip dist/app.zip src/app.js',
    'Compress-Archive -Path build/app.apk -DestinationPath src/app.zip', 'cp build/*.apk dist/app.apk'
  ]) assert.ok(deny(command), command);
  for (const workdir of ['..', '../outside', 'C:\\elsewhere', '/external', '.git', '$HOME', 'D:relative']) {
    assert.ok(deny('gradle build', { workdir }), workdir);
  }
  for (const name of ['terminal_send', 'cua_run_code', 'write', 'apply_patch']) assert.ok(deny('gradle build', {}, name));
  assert.ok(deny('gradle build', { script: 'rm file' }));
  assert.ok(boundaryDenial(call('gradle build'), enforced, undefined));
});

test('工作目录及交付路径中的链接不享受构建豁免', (t) => {
  t.mock.method(fs, 'lstatSync', file => ({ isSymbolicLink: () => file.endsWith('linked') }));
  assert.ok(deny('gradle build', { workdir: 'sdk/linked/android' }));
  assert.ok(deny('cp build/a.apk dist/linked/a.apk'));
  assert.ok(deny('zip dist/a.zip build/linked/a.apk'));
  assert.equal(deny('zip dist/a.zip build/app/a.apk'), undefined);
});

test('已批准的契约仍校验工作目录和产物目标，其他模式不变', () => {
  const state = { ...enforced, approved: true, approvedVersion: 2, draftVersion: 2,
    draft: { allowedPaths: ['build/**', 'dist/**'], forbiddenPaths: ['dist/private/**'] } };
  assert.ok(boundaryDenial(call('gradle test', { workdir: 'dist/private' }), state, root));
  assert.ok(boundaryDenial(call('zip dist/private/app.zip build/app.apk'), state, root));
  assert.ok(boundaryDenial(call('zip release/app.zip build/app.apk'), state, root));
  assert.equal(boundaryDenial(call('zip dist/app.zip build/app.apk'), state, root), undefined);
  for (const mode of ['off', 'advisory']) assert.equal(boundaryDenial(call('unknown'), { mode }, root), undefined);
});
