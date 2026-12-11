import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

interface WatchPluginFn {
  (config: Record<string, unknown>): {
    mods: {
      ios: {
        xcodeproj: (arg: {
          modResults: unknown
          modRequest: {
            platformProjectRoot: string
            projectRoot: string
            projectName: string
          }
        }) => Promise<unknown>
      }
    }
  }
  _swiftSources: {
    WATCH_BRIDGE_SWIFT: string
  }
}

interface PbxProject {
  parseSync: () => void
  pbxNativeTargetSection: () => Record<
    string,
    {
      name?: string
      productType?: string
      buildConfigurationList?: string
      dependencies?: unknown[]
    }
  >
  pbxXCBuildConfigurationSection: () => Record<
    string,
    { buildSettings: Record<string, unknown> }
  >
  pbxXCConfigurationList: () => Record<
    string,
    { buildConfigurations: Array<{ value: string }> }
  >
  pbxFileReferenceSection: () => Record<string, { path?: string }>
  getFirstTarget: () => { firstTarget: { dependencies: unknown[] } }
  hash: {
    project: {
      objects: {
        PBXCopyFilesBuildPhase?: Record<
          string,
          {
            name?: string
            dstPath?: string
            dstSubfolderSpec?: number
            files?: unknown[]
          }
        >
      }
    }
  }
}

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const withHermesWatchApp = require(
  resolve(MOBILE_DIR, 'config-plugins/withHermesWatchApp.js'),
) as WatchPluginFn
const xcode = require('xcode') as { project: (pbxPath: string) => PbxProject }

function createMinimalPbxprojFixture(dir: string): PbxProject {
  const pbxPath = join(dir, 'HermesConnect.xcodeproj', 'project.pbxproj')
  mkdirSync(join(dir, 'HermesConnect.xcodeproj'), { recursive: true })
  mkdirSync(join(dir, 'HermesConnect'), { recursive: true })
  const minimal = `// !$*UTF8*$!
{
  archiveVersion = 1;
  classes = {};
  objectVersion = 54;
  objects = {
/* Begin PBXBuildFile section */
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
    13B07F961A680F5B00A75B9A /* HermesConnect.app */ = {
      isa = PBXFileReference;
      explicitFileType = wrapper.application;
      includeInIndex = 0;
      path = HermesConnect.app;
      sourceTree = BUILT_PRODUCTS_DIR;
    };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
    13B07F8C1A680F5B00A75B9A /* Frameworks */ = {
      isa = PBXFrameworksBuildPhase;
      buildActionMask = 2147483647;
      files = ();
      runOnlyForDeploymentPostprocessing = 0;
    };
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
    83CBB9F61A601CBA00E9B192 /* mainGroup */ = {
      isa = PBXGroup;
      children = (
        13B07FAE1A68108700A75B9A /* HermesConnect */,
        83CBBA001A601CBA00E9B192 /* Products */,
        2D16E6871FA4F8E400B85C8A /* Frameworks */,
      );
      sourceTree = "<group>";
    };
    13B07FAE1A68108700A75B9A /* HermesConnect */ = {
      isa = PBXGroup;
      children = ();
      name = HermesConnect;
      sourceTree = "<group>";
    };
    83CBBA001A601CBA00E9B192 /* Products */ = {
      isa = PBXGroup;
      children = (
        13B07F961A680F5B00A75B9A /* HermesConnect.app */,
      );
      name = Products;
      sourceTree = "<group>";
    };
    2D16E6871FA4F8E400B85C8A /* Frameworks */ = {
      isa = PBXGroup;
      children = ();
      name = Frameworks;
      sourceTree = "<group>";
    };
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
    13B07F861A680F5B00A75B9A /* HermesConnect */ = {
      isa = PBXNativeTarget;
      buildConfigurationList = 13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "HermesConnect" */;
      buildPhases = (
        13B07F871A680F5B00A75B9A /* Sources */,
        13B07F8C1A680F5B00A75B9A /* Frameworks */,
        13B07F8E1A680F5B00A75B9A /* Resources */,
      );
      buildRules = ();
      dependencies = ();
      name = HermesConnect;
      productName = HermesConnect;
      productReference = 13B07F961A680F5B00A75B9A /* HermesConnect.app */;
      productType = "com.apple.product-type.application";
    };
/* End PBXNativeTarget section */

/* Begin PBXProject section */
    83CBB9F71A601CBA00E9B192 /* Project object */ = {
      isa = PBXProject;
      buildConfigurationList = 83CBB9FA1A601CBA00E9B192;
      compatibilityVersion = "Xcode 14.0";
      mainGroup = 83CBB9F61A601CBA00E9B192;
      productRefGroup = 83CBBA001A601CBA00E9B192;
      projectDirPath = "";
      projectRoot = "";
      targets = (
        13B07F861A680F5B00A75B9A /* HermesConnect */,
      );
    };
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
    13B07F8E1A680F5B00A75B9A /* Resources */ = {
      isa = PBXResourcesBuildPhase;
      buildActionMask = 2147483647;
      files = ();
      runOnlyForDeploymentPostprocessing = 0;
    };
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
    13B07F871A680F5B00A75B9A /* Sources */ = {
      isa = PBXSourcesBuildPhase;
      buildActionMask = 2147483647;
      files = ();
      runOnlyForDeploymentPostprocessing = 0;
    };
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
    13B07F941A680F5B00A75B9A /* Debug */ = {
      isa = XCBuildConfiguration;
      buildSettings = { PRODUCT_NAME = HermesConnect; };
      name = Debug;
    };
    13B07F951A680F5B00A75B9A /* Release */ = {
      isa = XCBuildConfiguration;
      buildSettings = { PRODUCT_NAME = HermesConnect; };
      name = Release;
    };
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
    13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "HermesConnect" */ = {
      isa = XCConfigurationList;
      buildConfigurations = (
        13B07F941A680F5B00A75B9A /* Debug */,
        13B07F951A680F5B00A75B9A /* Release */,
      );
      defaultConfigurationIsVisible = 0;
      defaultConfigurationName = Release;
    };
    83CBB9FA1A601CBA00E9B192 = {
      isa = XCConfigurationList;
      buildConfigurations = ();
      defaultConfigurationIsVisible = 0;
    };
/* End XCConfigurationList section */
  };
  rootObject = 83CBB9F71A601CBA00E9B192 /* Project object */;
}
`
  writeFileSync(pbxPath, minimal)
  const proj = xcode.project(pbxPath)
  proj.parseSync()
  return proj
}

describe('withHermesWatchApp config plugin', () => {
  it.skipIf(process.platform !== 'darwin')(
    'parses HermesWatchBridge.swift cleanly with swiftc -parse',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hermes-watch-bridge-'))
      try {
        const swiftPath = join(tmp, 'HermesWatchBridge.swift')
        writeFileSync(
          swiftPath,
          withHermesWatchApp._swiftSources.WATCH_BRIDGE_SWIFT,
        )
        const res = spawnSync('swiftc', ['-parse', swiftPath], {
          encoding: 'utf8',
        })
        expect(res.status).toBe(0)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    },
    30_000,
  )

  it('adds single-target watchOS 10+ target, Embed Watch Content phase, icon, and Swift sources cleanly', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hermes-watch-pbx-'))
    try {
      const pbx = createMinimalPbxprojFixture(tmp)
      const cfg = withHermesWatchApp({
        name: 'Hermes Connect',
        slug: 'hermes-mobile',
        version: '0.1.0',
        ios: { bundleIdentifier: 'dev.hermesconnect.app', buildNumber: '31' },
      })

      await cfg.mods.ios.xcodeproj({
        modResults: pbx,
        modRequest: {
          platformProjectRoot: tmp,
          projectRoot: MOBILE_DIR,
          projectName: 'HermesConnect',
        },
      })

      expect(existsSync(join(tmp, 'HermesConnect', 'HermesWatchBridge.swift'))).toBe(true)
      expect(existsSync(join(tmp, 'HermesConnect', 'HermesWatchBridge.m'))).toBe(true)

      const watchDir = join(tmp, 'HermesWatch')
      const plist = readFileSync(join(watchDir, 'Info.plist'), 'utf8')
      expect(plist).toContain('<key>WKApplication</key>')
      expect(plist).toContain('<true/>')
      expect(plist).toContain('<string>dev.hermesconnect.app</string>')
      expect(plist).toContain('<key>WKRunsIndependentlyOfCompanionApp</key>')
      expect(plist).not.toContain('NSExtension')
      expect(
        existsSync(join(watchDir, 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon.png')),
      ).toBe(true)
      expect(existsSync(join(watchDir, 'E2EChannel.swift'))).toBe(true)
      expect(existsSync(join(watchDir, 'HermesWatchApp.swift'))).toBe(true)

      const watchTarget = Object.values(pbx.pbxNativeTargetSection()).find(
        (t) =>
          t &&
          typeof t === 'object' &&
          String(t.name || '').replace(/^"|"$/g, '') === 'HermesWatch',
      )
      expect(watchTarget).toBeDefined()
      expect(watchTarget!.productType).toBe('"com.apple.product-type.application"')

      const configs = pbx.pbxXCBuildConfigurationSection()
      const cfgList = pbx.pbxXCConfigurationList()[watchTarget!.buildConfigurationList!]!
      expect(cfgList.buildConfigurations.length).toBeGreaterThanOrEqual(2)
      for (const item of cfgList.buildConfigurations) {
        const bs = configs[item.value]!.buildSettings
        expect(bs.SDKROOT).toBe('watchos')
        expect(bs.SUPPORTED_PLATFORMS).toBe('"watchos watchsimulator"')
        expect(bs.WATCHOS_DEPLOYMENT_TARGET).toBe('10.0')
        expect(bs.TARGETED_DEVICE_FAMILY).toBe('4')
        expect(bs.SKIP_INSTALL).toBe('YES')
        expect(bs.PRODUCT_BUNDLE_IDENTIFIER).toBe(
          '"dev.hermesconnect.app.watchkitapp"',
        )
        expect(bs.IPHONEOS_DEPLOYMENT_TARGET).toBeUndefined()
      }

      const mainTarget = pbx.getFirstTarget().firstTarget
      expect(mainTarget.dependencies.length).toBe(1)
      expect(watchTarget!.dependencies!.length).toBe(0)

      const copyPhases = pbx.hash.project.objects.PBXCopyFilesBuildPhase || {}
      const embedWatch = Object.values(copyPhases).find(
        (p) => p && typeof p === 'object' && p.name === '"Embed Watch Content"',
      )
      expect(embedWatch).toBeDefined()
      expect(embedWatch!.dstPath).toBe('"$(CONTENTS_FOLDER_PATH)/Watch"')
      expect(embedWatch!.dstSubfolderSpec).toBe(16)
      expect(embedWatch!.files!.length).toBe(1)

      const fileRefs = Object.values(pbx.pbxFileReferenceSection()).filter(
        (r) =>
          r && typeof r === 'object' && String(r.path || '').includes('HermesWatch.app'),
      )
      expect(fileRefs.length).toBe(1)

      const orphanPrivacyRefs = Object.values(pbx.pbxFileReferenceSection()).filter(
        (r) =>
          r &&
          typeof r === 'object' &&
          String(r.path || '').includes('PrivacyInfo.xcprivacy'),
      )
      expect(orphanPrivacyRefs.length).toBe(0)

      // Second prebuild pass must be idempotent without throwing or duplicating targets/phases.
      await cfg.mods.ios.xcodeproj({
        modResults: pbx,
        modRequest: {
          platformProjectRoot: tmp,
          projectRoot: MOBILE_DIR,
          projectName: 'HermesConnect',
        },
      })
      const watchTargetsAfter = Object.values(pbx.pbxNativeTargetSection()).filter(
        (t) =>
          t &&
          typeof t === 'object' &&
          String(t.name || '').replace(/^"|"$/g, '') === 'HermesWatch',
      )
      expect(watchTargetsAfter.length).toBe(1)
      expect(mainTarget.dependencies.length).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
