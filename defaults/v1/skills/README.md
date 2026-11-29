# Default workspace skills

Add each reviewed skill as one direct child directory containing `SKILL.md`:

```text
skills/
  example/
    SKILL.md
    references/
    scripts/
```

Do not put credentials in this bundle. To change defaults for future workspaces, create a new versioned bundle directory, update `WH_DEFAULT_BUNDLE_VERSION` in the image build, and rebuild the image. Existing workspace volumes retain their pinned copy.
