require 'json'
package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))
Pod::Spec.new do |s|
  s.name = 'SenloArchiveDirectory'
  s.version = package['version']
  s.summary = package['description']
  s.description = package['description']
  s.license = package['license']
  s.author = 'senlo'
  s.homepage = 'https://github.com/ReSynapse/senlo'
  s.platforms = { :ios => '16.4' }
  s.swift_version = '6.0'
  s.source = { :git => 'https://github.com/ReSynapse/senlo.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.{h,m,swift}'
  s.resource_bundles = { 'SenloArchiveDirectory_privacy' => ['PrivacyInfo.xcprivacy'] }
end
