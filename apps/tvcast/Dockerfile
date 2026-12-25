FROM python:3.13-slim
RUN pip install --no-cache-dir pychromecast==14.* && useradd --system --uid 1000 --no-create-home app
WORKDIR /app
COPY server.py tv.html ./
USER app
ENV PYTHONUNBUFFERED=1
EXPOSE 8795 8796
CMD ["python", "server.py"]
