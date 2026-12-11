const fs = require('fs')
const path = require('path')

function addMainBridgeFiles(pbxProject, platformRoot, projectName, files) {
  const mainDir = path.join(platformRoot, projectName)
  fs.mkdirSync(mainDir, { recursive: true })
  const mainTarget = pbxProject.getFirstTarget()
  const mainGroupKey =
    pbxProject.findPBXGroupKey({ name: projectName }) ||
    pbxProject.findPBXGroupKey({ path: projectName })
  for (const [filename, content] of files) {
    fs.writeFileSync(path.join(mainDir, filename), content)
    pbxProject.addSourceFile(
      `${projectName}/${filename}`,
      { target: mainTarget.uuid },
      mainGroupKey,
    )
  }
}

function ensureIosAppExtensionTarget(
  pbxProject,
  {
    extensionName,
    extensionBundleId,
    sourceFile,
    deploymentTarget,
    marketingVersion,
    buildVersion,
    extraBuildSettings = {},
  },
) {
  const existingExtTarget = Object.values(
    pbxProject.pbxNativeTargetSection() || {},
  ).find(
    t =>
      t &&
      typeof t === 'object' &&
      String(t.name || '').replace(/^"|"$/g, '') === extensionName,
  )

  if (!existingExtTarget) {
    pbxProject.hash.project.objects.PBXTargetDependency =
      pbxProject.hash.project.objects.PBXTargetDependency || {}
    pbxProject.hash.project.objects.PBXContainerItemProxy =
      pbxProject.hash.project.objects.PBXContainerItemProxy || {}

    const target = pbxProject.addTarget(
      extensionName,
      'app_extension',
      extensionName,
      extensionBundleId,
    )

    const extGroup = pbxProject.pbxCreateGroup(extensionName, extensionName)
    const rootGroupKey = pbxProject.getFirstProject().firstProject.mainGroup
    pbxProject.addToPbxGroup(extGroup, rootGroupKey)

    pbxProject.addBuildPhase(
      [`${extensionName}/${sourceFile}`],
      'PBXSourcesBuildPhase',
      'Sources',
      target.uuid,
    )
    pbxProject.addBuildPhase(
      [],
      'PBXFrameworksBuildPhase',
      'Frameworks',
      target.uuid,
    )
  }

  const configs = pbxProject.pbxXCBuildConfigurationSection()
  for (const key of Object.keys(configs)) {
    const cfg = configs[key]
    if (
      cfg &&
      typeof cfg === 'object' &&
      cfg.buildSettings &&
      cfg.buildSettings.PRODUCT_NAME === `"${extensionName}"`
    ) {
      Object.assign(cfg.buildSettings, {
        PRODUCT_BUNDLE_IDENTIFIER: `"${extensionBundleId}"`,
        IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
        SWIFT_VERSION: '5.0',
        TARGETED_DEVICE_FAMILY: '"1,2"',
        INFOPLIST_FILE: `${extensionName}/Info.plist`,
        CURRENT_PROJECT_VERSION: buildVersion,
        MARKETING_VERSION: marketingVersion,
        SKIP_INSTALL: 'YES',
        GENERATE_INFOPLIST_FILE: 'NO',
        CLANG_ENABLE_MODULES: 'YES',
        ...extraBuildSettings,
      })
    }
  }
}

module.exports = {
  addMainBridgeFiles,
  ensureIosAppExtensionTarget,
}
