// Photos picked for reading or for a podcast.
export const MAX_PICTURES = 10;

export interface Picture { imageBase64: string; mediaType: string; name: string; preview: string }

const readAsDataUrl = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});

// Phone photos are several megabytes each, too big to send ten of; 2000px keeps printed text sharp.
const shrink = (file: File) => new Promise<string>((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.onload = () => {
    const scale = Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(url);
    resolve(canvas.toDataURL('image/jpeg', 0.85));
  };
  image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open picture')); };
  image.src = url;
});

export const readPicture = async (file: File): Promise<Picture> => {
  const data = await shrink(file).catch(() => readAsDataUrl(file));
  return {
    imageBase64: data.split(',')[1],
    mediaType: data.slice(5, data.indexOf(';')),
    name: file.name,
    preview: data,
  };
};
