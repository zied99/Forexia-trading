"""Forexia : transcription d'un message vocal (Telegram .oga/.ogg, .mp3, .m4a, .wav…) en texte, sur ce PC.

Utilisé par l'outil MCP « transcribe_audio » : l'agent ne peut pas écouter un fichier audio, il lit sa transcription.
Moteur : faster-whisper (Whisper d'OpenAI, local, sans compte ni envoi du son sur Internet).
Installation (une fois, faite par agent-telegram.bat) :  python -m pip install faster-whisper
Le premier appel télécharge le modèle (« small » : ~460 Mo, gardé ensuite dans le cache de l'utilisateur).

Usage : python transcrire.py FICHIER [langue=fr] [modèle=small]
Sortie : une ligne JSON {"text": ..., "language": ..., "seconds": ...} ou {"error": ...}
"""
import json
import os
import sys
import time


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage : transcrire.py FICHIER [langue] [modèle]"}, ensure_ascii=False))
        return 2
    path = sys.argv[1]
    lang = (sys.argv[2] if len(sys.argv) > 2 else "fr") or None
    if lang == "auto":
        lang = None
    model_name = (sys.argv[3] if len(sys.argv) > 3 else "") or os.environ.get("FOREXIA_WHISPER_MODEL", "small")
    if not os.path.isfile(path):
        print(json.dumps({"error": "fichier introuvable : " + path}, ensure_ascii=False))
        return 2
    try:
        from faster_whisper import WhisperModel
    except Exception:
        print(json.dumps({"error": "faster-whisper n'est pas installé sur ce PC. Installez-le une fois : python -m pip install faster-whisper (ou relancez agent-telegram.bat, qui le fait).", "missing": "faster-whisper"}, ensure_ascii=False))
        return 3
    # PyAV 16 et plus refusent l'option metadata_errors que faster-whisper passe encore : on la retire si besoin
    try:
        import av
        _open = av.open

        def _av_open(*args, **kw):
            try:
                return _open(*args, **kw)
            except TypeError:
                kw.pop("metadata_errors", None)
                return _open(*args, **kw)
        av.open = _av_open
    except Exception:
        pass
    t0 = time.time()
    try:
        model = WhisperModel(model_name, device="cpu", compute_type="int8")
        segments, info = model.transcribe(path, language=lang, vad_filter=True, beam_size=5)
        text = " ".join(s.text.strip() for s in segments).strip()
    except Exception as e:  # fichier illisible, modèle non téléchargeable (pas d'Internet)…
        print(json.dumps({"error": "transcription impossible : " + str(e)}, ensure_ascii=False))
        return 1
    print(json.dumps({"text": text, "language": info.language, "durationSec": round(info.duration, 1), "seconds": round(time.time() - t0, 1), "model": model_name}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
