FROM python:3.13-slim
WORKDIR /app
RUN pip install --no-cache-dir requests==2.34.2 cryptography==51.0.1 tzdata
# код библиотеки прочитан 31.12.2026 (ходит только на xiaomi.com и hlth.io.mi.com); обновлять — только перечитав
RUN echo "mifit==0.4.1 --hash=sha256:a139794c34eef66c9c7324edd64ee71bd554cf1f3722e1f018d5f22231e6caa8" > /tmp/r.txt \
 && pip install --no-cache-dir --no-deps --require-hashes -r /tmp/r.txt
COPY mi_sleep.py .
RUN useradd --uid 10002 --create-home misleep && mkdir -m 700 /state && chown misleep /state
USER misleep
ENV HOME=/state PYTHONUNBUFFERED=1
CMD ["python", "mi_sleep.py", "run"]
