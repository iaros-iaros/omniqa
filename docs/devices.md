# Where native apps run: device runners

A project with a `platform` (`ios`, `android`, `macos`, `linux`) runs its app through
[agent-device](https://github.com/callstack/agent-device). `devices` in `omniqa.config.ts` says where each
platform's apps run; a platform without an entry runs **locally**. `omniqa doctor` checks the chosen runner per
platform, and a device project whose platform has `runner: "none"` is a config error.

```ts
devices: {
  ios: { runner: "local" },                                                                  // simulators on this Mac (default)
  android: { runner: "remote", url: "https://vps.example/agent-device", tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" },
  macos: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" },
  linux: { runner: "none" },
},
```

| Runner | Needs | Env vars (names in config, values in `.env` or CI secrets) |
|---|---|---|
| `local` | The platform's toolchain on this machine: Xcode with its iOS platform for iOS (`xcodebuild -downloadPlatform iOS`), the Android SDK with `adb` and an emulator for Android, Swift for macOS, AT-SPI for Linux; `agent-device doctor` (OmniQA's `install.sh` links the version it pins next to `omniqa`) says what is missing | none |
| `remote` | A host running `agent-device proxy` that reaches the devices; `url` is its base url ending in `/agent-device` | `tokenEnv` (default `AGENT_DEVICE_DAEMON_AUTH_TOKEN`): the token the proxy printed when it started |
| `cloud` | An agent-device [device cloud](https://oss.callstack.com/agent-device/docs/device-clouds): `provider` is `browserstack`, `aws-device-farm`, `testmu` or `limrun` | `tokenEnv` names the credential `omniqa doctor` checks; agent-device itself reads the provider's own variables (BrowserStack: `BROWSERSTACK_USERNAME` and `BROWSERSTACK_ACCESS_KEY`; AWS Device Farm: the AWS credentials and region; TestMu and Limrun: their API keys, see agent-device's page) |
| `none` | nothing: the platform is not tested here | none |

iOS and macOS apps always need a Mac: on a Linux or Windows host `omniqa doctor` says so and points at `remote` or
`cloud`. agent-device documents no Windows host at all (its code carries `win32` paths for ADB, so Android from Windows
may work, untested); `omniqa doctor` on Windows says that too.

## Mobile web on real engines: Chrome on Android, Safari on an iOS simulator

(Desktop Firefox is its own tier, a web project on a Firefox descriptor over WebDriver BiDi: the Firefox section of [docs/reference.md](reference.md).)

Phones are the emulation tier by default (`device: "iPhone 17"` on the pinned Chrome, see the
[reference](reference.md#mobile-web)). Two more projects run a web product on a real mobile engine:

```ts
projects: [
  { name: "desktop" },
  { name: "android-web", android: {} },                                                       // Chrome on the one device adb lists; { serial: "emulator-5554" } picks one
  { name: "ios-safari", platform: "ios", app: "com.apple.mobilesafari", device: "iPhone 17" }, // Safari on that simulator (device optional: the booted one)
],
```

**Chrome on Android** (`android`). OmniQA finds `adb` under `ANDROID_HOME` (or `ANDROID_SDK_ROOT`, else on PATH), brings
Chrome up on the device (its launcher activity, so no tab is opened), forwards its DevTools socket (`adb forward tcp:0 localabstract:chrome_devtools_remote`)
and drives it over the same protocol as the pinned Chrome: contexts, pages, network, console, screenshots and the action loop
are the desktop ones; nothing is emulated over the real screen (`viewport: null`), `--headed` means nothing, and Chrome keeps
running after the run with its own profile. An environment served on this machine (`http://127.0.0.1:<port>` or `localhost`)
is reversed to the device (`adb reverse tcp:0 tcp:<port>`: the device picks its own port, since a fixed one is refused when
anything on the device holds it) and the pages see the environment at that port, so the sample shop and a local dev server
run on the phone unchanged; a stage on the network is reached as is. `omniqa doctor` prints `project android-web: Chrome
156.0.8078.79 on emulator-5554 (chrome on android tier: …)`, or the problem: no `adb`, no device (`adb devices` lists none, or
not the serial, or one that is `unauthorized` until the phone's USB debugging prompt is accepted), more than one device without
a serial, no Chrome on it. Verified on the `Medium_Phone_API_36.1` emulator
of a `google_apis_playstore` image (Chrome 156): AOSP images carry no Chrome, Google APIs and Play Store images do. A headless
emulator on a Mac or a Linux host with KVM:

```bash
$ANDROID_HOME/emulator/emulator -avd Medium_Phone_API_36.1 -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect &
adb wait-for-device && adb shell getprop sys.boot_completed      # 1 when booted
omniqa doctor && omniqa test --project android-web
```

The same job on GitHub Actions, with the emulator runner (a Linux runner has KVM once its udev rule allows it):

```yaml
jobs:
  android-web:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm
      - run: curl -fsSL https://github.com/iaros-iaros/omniqa/releases/latest/download/install.sh | sh
      - run: omniqa install --with-deps                    # the pinned Chrome for the desktop project
      - uses: reactivecircus/android-emulator-runner@v2
        with:
          api-level: 35
          target: google_apis                               # Chrome is on the Google APIs images, not on AOSP ones
          arch: x86_64
          script: omniqa test --project android-web --env staging --replay
```

**Safari on an iOS simulator** (`platform: "ios"` with `app: "com.apple.mobilesafari"`). The device engine opens Safari on the
environment's url through agent-device (`simctl openurl`), waits for the screen to settle (Safari's tree is empty until the
page renders), and the agent works from Safari's accessibility tree: the page's headings, links, buttons, fields and text as
rows beside a screenshot, the address bar as the text field "Address", the toolbar's Back, Forward, Share, Bookmarks and
Tabs as the browser's; `navigate` opens a path of the site, `press "Back"` is the system back. There is no DOM, network or
console behind the rows, `logIn` is not available (the login form is on the page: `agent.do` fills it), and the `api`
fixture runs from this machine. This is the real iOS WebKit, which the emulation tier is not (an iPhone descriptor on the
pinned Chrome is Blink's layout and touch; the previous WebKit tier was Playwright's desktop WebKit with a mobile layout,
not iOS Safari either). Needs a Mac with Xcode and its iOS platform, or a Mac behind
`agent-device proxy` (below); `omniqa doctor` checks the simulator and that Safari is listed. `fill` on a web field types into the
field agent-device tapped (its own fill cannot clear a web field), so a field that already holds text keeps it in front of the new one. A page without a viewport meta
is laid out 980 px wide and its fields come out a few points tall, which agent-device cannot fill: the sample shop carries the
meta, and the emulation tier's probe (`document.documentElement.clientWidth`) catches a product that lacks it.

## Android emulators on a Linux VPS with KVM, reached through the remote proxy

On the VPS (Ubuntu or Debian; the emulator needs `/dev/kvm`, which bare-metal and KVM-enabled VMs have and most cheap
VMs do not: `ls -l /dev/kvm` or `kvm-ok` from `cpu-checker`):

```bash
sudo apt-get install -y openjdk-17-jre-headless unzip
mkdir -p ~/android/cmdline-tools && cd ~/android/cmdline-tools
curl -LO https://dl.google.com/android/repository/commandlinetools-linux-latest.zip && unzip commandlinetools-linux-*.zip && mv cmdline-tools latest
export ANDROID_HOME=~/android ANDROID_SDK_ROOT=~/android PATH=~/android/cmdline-tools/latest/bin:~/android/platform-tools:~/android/emulator:$PATH
yes | sdkmanager --licenses
sdkmanager "platform-tools" "emulator" "platforms;android-35" "system-images;android-35;google_apis;x86_64"
avdmanager create avd -n Pixel_9 -k "system-images;android-35;google_apis;x86_64" -d pixel_9
emulator -avd Pixel_9 -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect &
adb wait-for-device && adb shell getprop sys.boot_completed
npm install -g agent-device@0.21.28 && agent-device doctor --platform android
agent-device proxy --port 4310          # prints the daemon auth token: keep it secret
```

Expose port 4310 to the client through a tunnel or a reverse proxy with TLS (`cloudflared tunnel --url
http://127.0.0.1:4310`, `ngrok http 4310`, or nginx with a certificate); the proxy binds `127.0.0.1` by default and
`--host 0.0.0.0` is for private networks only. A restart mints a new token unless the proxy is started with
`--daemon-auth-token`. On the machine running the tests:

```ts
devices: { android: { runner: "remote", url: "https://vps.example/agent-device", tokenEnv: "AGENT_DEVICE_DAEMON_AUTH_TOKEN" } },
```

with `AGENT_DEVICE_DAEMON_AUTH_TOKEN=<the token>` in `.env` (never committed). `omniqa doctor` then reports the token
name, `GET <url>/health`, agent-device's own doctor through the proxy, the booted emulator and the app. Leases expire
after five minutes without commands; `omniqa test` opens and closes a session per test. The same proxy serves the
Android build named by the project's `app` or the environment's `apps.android` (a package name of an installed app, or
a path to an `.apk` on the client, which agent-device uploads).

## iOS on a Mac: this machine, or a Mac mini as the iOS host

Locally nothing is needed beyond Xcode with its iOS platform installed (`xcodebuild -downloadPlatform iOS`); agent-device
builds its XCUITest runner on the first tap and boots the simulator named by the project's `device` (or uses the booted
one). A Mac elsewhere (a Mac mini, a CI Mac) runs the same two commands as the VPS, `agent-device doctor --platform ios`
and `agent-device proxy --port 4310`, behind the same kind of tunnel, and the client config is
`devices: { ios: { runner: "remote", url: "https://mac-mini.example/agent-device" } }`.

## Device clouds

`devices: { ios: { runner: "cloud", provider: "browserstack", tokenEnv: "BROWSERSTACK_ACCESS_KEY" } }` makes
agent-device allocate a hosted device at `open`; the app is the build the provider holds (`app` or `apps.<platform>`
names it the way the provider expects). `omniqa doctor` checks the named credential is set and asks the provider for its
devices; everything else (uploads, device choice, orientation) is agent-device's device-cloud configuration.
