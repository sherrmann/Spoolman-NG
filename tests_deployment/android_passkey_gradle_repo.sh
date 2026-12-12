#!/usr/bin/env bash
# Prepare the exact Expo / React Native toolchain plugin in an isolated repository.
set -euo pipefail
root="${1:?provide a temporary Gradle repository directory}"
portal=https://plugins.gradle.org/m2
artifacts=https://plugins-artifacts.gradle.org/org.gradle.toolchains/foojay-resolver/1.0.0
marker=org/gradle/toolchains/foojay-resolver-convention/org.gradle.toolchains.foojay-resolver-convention.gradle.plugin/1.0.0
module=org/gradle/toolchains/foojay-resolver/1.0.0
mkdir -p "$root/$marker" "$root/$module"

fetch() {
  local url="$1" digest="$2" target="$3"
  curl --fail --silent --show-error --location --retry 3 --max-time 40 "$url" --output "$root/$target"
  printf '%s  %s\n' "$digest" "$root/$target" | sha256sum --check
}

marker_name=org.gradle.toolchains.foojay-resolver-convention.gradle.plugin-1.0.0.pom
fetch "$portal/$marker/$marker_name" f133249a18754ae6a1d2701d00d849b1afba7b0683ddb5fc1b18a70071cec2fa "$marker/$marker_name"
while read -r digest extension; do
  name="foojay-resolver-1.0.0.$extension"
  fetch "$artifacts/$digest/$name" "$digest" "$module/$name"
done <<'RESOLVER_ARTIFACTS'
9bc48b49e422d9edabc396ac18d8b041dfc22212d7fae8e35667d285d481029a pom
6190cf0e42e664c11e1ac0a785699ab02b549cea34392c679f36d8a2c550fcb9 module
78b86a47dfdf7697c9bd15da78983fd80da7247d6e02fc106bdf07e0388b60a8 jar
RESOLVER_ARTIFACTS

cat > "$root/plugin-repo.gradle" <<'GRADLE_INIT'
def centralMirror = "https://maven-central.storage-download.googleapis.com/maven2/"
def mirrorDeclaredCentral = { repositories ->
    def redirect = { repo ->
        if (repo instanceof org.gradle.api.artifacts.repositories.MavenArtifactRepository &&
            repo.url?.toString()?.replaceFirst('/+$', '') == 'https://repo.maven.apache.org/maven2') {
            repo.setUrl(centralMirror)
        }
    }
    repositories.each(redirect)
    repositories.whenObjectAdded(redirect)
}
beforeSettings { settings ->
    mirrorDeclaredCentral(settings.pluginManagement.repositories)
    mirrorDeclaredCentral(settings.dependencyResolutionManagement.repositories)
    settings.dependencyResolutionManagement.repositories.maven { url = uri(centralMirror) }
    settings.pluginManagement.repositories.maven {
        url = uri(System.getenv("PASSKEY_FOOJAY_REPO"))
        content {
            includeModule("org.gradle.toolchains.foojay-resolver-convention",
                "org.gradle.toolchains.foojay-resolver-convention.gradle.plugin")
            includeModule("org.gradle.toolchains", "foojay-resolver")
        }
    }
    settings.pluginManagement.repositories.maven { url = uri(centralMirror) }
    // Declaring the local repository disables Gradle's default Plugin Portal.
    settings.pluginManagement.repositories.gradlePluginPortal()
}
beforeProject { project ->
    mirrorDeclaredCentral(project.buildscript.repositories)
    mirrorDeclaredCentral(project.repositories)
    project.buildscript.repositories.maven { url = uri(centralMirror) }
    project.repositories.maven { url = uri(centralMirror) }
}
GRADLE_INIT
