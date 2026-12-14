import type { DefaultTheme, LocaleSpecificConfig } from 'vitepress';
import { referenceSidebarItems } from './sidebar-reference-en.ts';

export const en = {
  lang: 'en-US',
  description:
    'Documentation site for JavaScript reverse engineering, browser automation, network capture, and extension development.',
  themeConfig: {
    nav: [
      { text: 'Home', link: '/en/' },
      { text: 'Guide', link: '/en/guide/getting-started' },
      { text: 'Reference', link: '/en/reference/' },
      { text: 'Extensions', link: '/en/extensions/' },
      { text: 'Operations', link: '/en/operations/doctor-and-artifacts' },
      { text: 'Contributing', link: '/en/contributing' },
      { text: 'About', link: '/en/about' },
    ],
    sidebar: {
      '/en/guide/': [
        {
          text: 'Guide',
          items: [
            { text: 'Getting Started', link: '/en/guide/getting-started' },
            { text: 'Best Practices', link: '/en/guide/best-practices' },
            { text: '.env and Configuration', link: '/en/guide/configuration' },
            { text: 'Telemetry', link: '/en/guide/telemetry' },
            { text: 'Tool Selection', link: '/en/guide/tool-selection' },
            { text: 'Troubleshooting', link: '/en/guide/troubleshooting' },
          ],
        },
        {
          text: 'Workflows',
          items: [
            { text: 'Capture, Then Sign', link: '/en/guide/capture-then-sign' },
            { text: 'Hook to Replay', link: '/en/guide/hook-to-replay' },
            { text: 'Deobfuscation Pipeline', link: '/en/guide/deobfuscate-pipeline' },
            { text: 'Binary to JS', link: '/en/guide/binary-to-js' },
            { text: 'Evidence Chain', link: '/en/guide/evidence-chain' },
          ],
        },
      ],
      '/en/extensions/': [
        {
          text: 'Extensions',
          items: [
            { text: 'Overview', link: '/en/extensions/' },
            { text: 'Templates and Paths', link: '/en/extensions/templates' },
            { text: 'Plugin Development Flow', link: '/en/extensions/plugin-development' },
            { text: 'Workflow Development Flow', link: '/en/extensions/workflow-development' },
            { text: 'Extension API and Runtime Boundaries', link: '/en/extensions/api' },
          ],
        },
      ],
      '/en/reference/': [
        {
          text: 'Reference',
          items: referenceSidebarItems,
        },
      ],
      '/en/operations/': [
        {
          text: 'Operations',
          items: [
            { text: 'Doctor and Artifact Cleanup', link: '/en/operations/doctor-and-artifacts' },
            { text: 'Security and Production', link: '/en/operations/security-and-production' },
          ],
        },
      ],
      '/en/contributing': [
        {
          text: 'Ecosystem & Contribution',
          items: [{ text: 'Contributing Guide', link: '/en/contributing' }],
        },
      ],
    },
    outline: { label: 'On this page' },
    editLink: {
      pattern: 'https://github.com/vmoranv/jshookmcp/edit/master/docs/:path',
      text: 'Edit this page on GitHub',
    },
    lastUpdated: { text: 'Last updated' },
    docFooter: {
      prev: 'Previous page',
      next: 'Next page',
    },
    returnToTopLabel: 'Back to top',
    sidebarMenuLabel: 'Menu',
    darkModeSwitchLabel: 'Theme',
  },
} satisfies LocaleSpecificConfig<DefaultTheme.Config>;
