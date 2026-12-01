package com.lucio.bishoptv;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.security.UnrecoverableKeyException;
import java.util.Arrays;

import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Chave que cifra a configuração e o cache (ver android.js).
 *
 * São duas: a chave mestra nunca sai do Android Keystore e só cifra a chave de
 * dados, que fica em SharedPreferences. O WebView usa a chave de dados com
 * WebCrypto: cifrar dezenas de MB direto no Keystore seria lento demais num
 * Firestick, e os dados teriam de passar pela ponte do Capacitor.
 */
@CapacitorPlugin(name = "SecureKey")
public class SecureKeyPlugin extends Plugin {

    private static final String TAG = "BishopTV";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "bishoptv-master";
    private static final String PREFS = "bishoptv-secure";
    private static final String PREF_KEY = "data-key";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int DATA_KEY_BYTES = 32;

    /** Devolve a chave de dados em base64, criando-a no primeiro uso. */
    @PluginMethod
    public synchronized void get(PluginCall call) {
        try {
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String wrapped = prefs.getString(PREF_KEY, null);
            byte[] dataKey = wrapped == null ? null : unwrap(wrapped, prefs);
            if (dataKey == null) dataKey = create(prefs);

            JSObject ret = new JSObject();
            ret.put("key", Base64.encodeToString(dataKey, Base64.NO_WRAP));
            Arrays.fill(dataKey, (byte) 0);
            call.resolve(ret);
        } catch (Exception e) {
            // Falha possivelmente passageira: a chave salva continua intacta.
            Log.w(TAG, "chave de dados indisponível", e);
            call.reject("Keystore: " + e.getClass().getSimpleName());
        }
    }

    /**
     * Devolve null se a chave mestra se perdeu de vez (não há como recuperar a
     * chave de dados). Outras falhas viram exceção, para que um erro passageiro
     * do Keystore não substitua uma chave ainda válida.
     */
    private byte[] unwrap(String wrapped, SharedPreferences prefs) throws Exception {
        try {
            SecretKey master = loadMaster();
            if (master != null) {
                byte[] raw = Base64.decode(wrapped, Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, master, new GCMParameterSpec(TAG_BITS, raw, 0, IV_BYTES));
                return cipher.doFinal(raw, IV_BYTES, raw.length - IV_BYTES);
            }
            Log.w(TAG, "a chave mestra não existe mais no Keystore");
        } catch (KeyPermanentlyInvalidatedException | UnrecoverableKeyException | AEADBadTagException e) {
            Log.w(TAG, "a chave mestra não abre mais a chave de dados", e);
        }
        // Guardada apenas para diagnóstico.
        prefs.edit().putString(PREF_KEY + "-" + System.currentTimeMillis(), wrapped).commit();
        return null;
    }

    private byte[] create(SharedPreferences prefs) throws Exception {
        SecretKey master = loadMaster();
        if (master == null) master = createMaster();

        byte[] dataKey = new byte[DATA_KEY_BYTES];
        new SecureRandom().nextBytes(dataKey);

        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, master);
        byte[] iv = cipher.getIV();
        if (iv.length != IV_BYTES) throw new GeneralSecurityException("IV inesperado");
        byte[] encrypted = cipher.doFinal(dataKey);
        byte[] out = Arrays.copyOf(iv, iv.length + encrypted.length);
        System.arraycopy(encrypted, 0, out, iv.length, encrypted.length);

        // commit() e não apply(): nada pode ser cifrado com uma chave que ainda
        // não foi gravada em disco.
        if (!prefs.edit().putString(PREF_KEY, Base64.encodeToString(out, Base64.NO_WRAP)).commit()) {
            throw new GeneralSecurityException("não foi possível gravar a chave");
        }
        return dataKey;
    }

    private static SecretKey loadMaster() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE);
        ks.load(null);
        return (SecretKey) ks.getKey(ALIAS, null);
    }

    private static SecretKey createMaster() throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }
}
