// Patch generated android MainActivity for @capgo/capacitor-social-login
// custom scopes (Drive) + ShelfSort TTS plugin registration.
// android/ is CI-generated (gitignored), so CI runs this after cap sync.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const path = 'android/app/src/main/java/com/shelfsort/app/MainActivity.java'
if (!existsSync(path)) { console.error(`missing ${path} — run cap add android first`); process.exit(1) }
const java = `package com.shelfsort.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.shelfsort.tts.ShelfSortTtsPlugin;
import ee.forgr.capacitor.social.login.ModifiedMainActivityForSocialLoginPlugin;

public class MainActivity extends BridgeActivity
        implements ModifiedMainActivityForSocialLoginPlugin {

    @Override
    public void IHaveModifiedTheMainActivityForTheUseWithSocialLoginPlugin() {}

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShelfSortTtsPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
    }
}
`
writeFileSync(path, java)
console.log('patched MainActivity (social-login marker + TTS plugin)')
