FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# ffmpeg provides ffmpeg + ffprobe for the processing pipelines; the DejaVu fonts draw burned-in captions (libass).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 clipo

WORKDIR /srv
COPY requirements.txt ./
RUN pip install -r requirements.txt
COPY app ./app

USER clipo
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
